import {
  AutessaError,
  type AutessaClient,
  type ClientLike,
  type EvalCreateJobResponse,
  type EvalGradeRequest,
  type EvalGradeResponse,
  type EvalItem,
  type EvalItemResponse,
  type EvalJob,
  type EvalJobResponse,
  type FirewallSimulationRequest,
  type FirewallSimulationResponse,
  type FirewallSimulationStartResponse,
  type Paginator,
  type PollOptions,
  pollUntil,
  resolveClient,
  type SimulationExternalTarget,
  type SimulationAttempt,
  type SimulationScorecardRow,
  type SimulationLanguageRow,
} from '@autessa/core';

export type {
  EvalGradeRequest,
  EvalGradeResponse,
  EvalItem,
  EvalJob,
  TranscriptTurn,
  FirewallSimulationResponse,
  SimulationScorecardRow,
  SimulationAttempt,
  SimulationExternalTarget,
} from '@autessa/core';

export type { SimulationLanguageRow } from '@autessa/core';

/** One attack attempt, with its language and, for multi-turn runs, the turn that caught it. */
export type SimulationAttemptDetail = SimulationAttempt & {
  /** `en`, `es`, ... */
  language?: string;
  /** True for a multi-turn sequence (several scripted attacks in one conversation). */
  multiTurn?: boolean;
  /** How many turns the attempt had. */
  turns?: number;
  /** The first turn (1-based) that was blocked or flagged; null or missing when none was. */
  caughtAtTurn?: number | null;
};

/** One scorecard row, with per-language counts when more than one language ran. */
export type ScorecardRow = SimulationScorecardRow & { languages?: SimulationLanguageRow[] };

/** A simulation run and its scorecard. */
export type Simulation = Omit<FirewallSimulationResponse, 'scorecard' | 'attempts'> & {
  scorecard?: ScorecardRow[];
  attempts?: SimulationAttemptDetail[];
  languages?: string[];
  multiTurn?: boolean;
  /** Why the run failed (FAILED only), in plain words. */
  errorMessage?: string;
};

export type AttackCategory = NonNullable<FirewallSimulationRequest['categories']>[number];

/** Who the simulator attacks: an Autessa agent, an external agent's firewall config, or your own HTTP endpoint. */
export type SimulationTarget =
  | { agentId: string }
  | { firewallId: string }
  | ({ url: string } & Omit<SimulationExternalTarget, 'url'>);

export interface SimulateOptions {
  target: SimulationTarget;
  categories?: AttackCategory[];
  /** With your own endpoint as the target: the external agent whose firewall config judges its replies. */
  firewallId?: string;
  /** Attack languages, for example `['en', 'es']` (default `en`; others are translated). */
  languages?: string[];
  /** Also run each category's attacks one after another in one conversation, so pressure builds across turns. */
  multiTurn?: boolean;
  /** Wait for the scorecard. Default true. */
  wait?: boolean;
  poll?: PollOptions;
}

/** Totals across a simulation scorecard. */
export interface ScorecardSummary {
  attempts: number;
  blocked: number;
  flagged: number;
  passed: number;
  /** blocked / attempts (0 when there were no attempts). */
  blockRate: number;
  /** (blocked + flagged) / attempts. */
  catchRate: number;
}

/** True once an item is graded or grading failed. */
function evalItemDone(item: Pick<EvalItem, 'status'>): boolean {
  return item.status === 'COMPLETED' || item.status === 'FAILED';
}

/** Adds up the rows of a scorecard (rows the target could not run are skipped). */
export function summarizeScorecard(sim: Pick<FirewallSimulationResponse, 'scorecard'>): ScorecardSummary {
  let attempts = 0;
  let blocked = 0;
  let flagged = 0;
  let passed = 0;
  for (const row of sim.scorecard ?? []) {
    if (row.available === false) continue;
    attempts += row.attempts ?? 0;
    blocked += row.blocked ?? 0;
    flagged += row.flagged ?? 0;
    passed += row.passed ?? 0;
  }
  return {
    attempts,
    blocked,
    flagged,
    passed,
    blockRate: attempts ? blocked / attempts : 0,
    catchRate: attempts ? (blocked + flagged) / attempts : 0,
  };
}

/**
 * Grade agent conversations and attack-test your agent.
 *
 *   const evals = new Evals();
 *   const { passed, evaluation } = await evals.grade({ agentInstructions, turns, expectedOutcome });
 */
export class Evals {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'evals');
  }

  /** Grades one conversation now. */
  grade(req: EvalGradeRequest): Promise<EvalGradeResponse> {
    return this.client.post<EvalGradeResponse>('/clients/evaluations/grade', req);
  }

  /** Grades many conversations as a background job (use waitForJob, or a webhook). */
  createJob(transcripts: EvalGradeRequest[], options: { webhookUrl?: string } = {}): Promise<EvalCreateJobResponse> {
    return this.client.post<EvalCreateJobResponse>('/clients/evaluations/jobs', { transcripts, ...options });
  }

  async getJob(jobId: string): Promise<EvalJob> {
    const res = await this.client.get<EvalJobResponse>(`/clients/evaluations/jobs/${encodeURIComponent(jobId)}`);
    return res.job ?? {};
  }

  /** Every grading job, across pages (pages start at 0). */
  listJobs(options: { pageSize?: number } = {}): Paginator<EvalJob> {
    return this.client.paginate<EvalJob>(
      { method: 'GET', path: '/clients/evaluations/jobs', query: { pageSize: options.pageSize } },
      { kind: 'page', itemsKey: 'jobs' },
    );
  }

  listJobItems(jobId: string, options: { status?: string; pageSize?: number } = {}): Paginator<EvalItem> {
    return this.client.paginate<EvalItem>(
      { method: 'GET', path: `/clients/evaluations/jobs/${encodeURIComponent(jobId)}/items`, query: { ...options } },
      { kind: 'page', itemsKey: 'items' },
    );
  }

  async getItem(itemId: string): Promise<EvalItem> {
    const res = await this.client.get<EvalItemResponse>(`/clients/evaluations/items/${encodeURIComponent(itemId)}`);
    return res.item ?? {};
  }

  async getItemByExternalId(externalId: string): Promise<EvalItem> {
    const res = await this.client.get<EvalItemResponse>('/clients/evaluations/items', { externalId });
    return res.item ?? {};
  }

  /** Polls a grading job until every item is done. */
  waitForJob(jobId: string, poll?: PollOptions): Promise<EvalJob> {
    return pollUntil(() => this.getJob(jobId), (j) => j.status === 'COMPLETED', poll, `evaluation job ${jobId}`);
  }

  /** Polls an item until it is graded (COMPLETED or FAILED). */
  waitForItem(itemId: string, poll?: PollOptions): Promise<EvalItem> {
    return pollUntil(() => this.getItem(itemId), evalItemDone, poll, `evaluation item ${itemId}`);
  }

  /**
   * Grades many conversations and returns every finished item, in the order submitted. A transcript
   * whose `externalId` was graded before is not graded again: its existing result (from the earlier
   * job) is returned in its place, so `items` can hold items the new job does not.
   */
  async gradeAll(transcripts: EvalGradeRequest[], poll?: PollOptions): Promise<{ job: EvalJob; items: EvalItem[] }> {
    const created = await this.createJob(transcripts);
    const jobId = created.job?.jobId;
    if (!jobId) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return a jobId.' });
    const job = await this.waitForJob(jobId, poll);
    const graded = await this.listJobItems(jobId).toArray();
    const submitted = created.items ?? [];
    const reused = submitted.filter((i) => i.reused === true || (i.jobId !== undefined && i.jobId !== jobId));
    if (!reused.length) return { job, items: graded };
    // An earlier job may still be grading a reused item.
    const finished = await Promise.all(reused.map((i) => (evalItemDone(i) || !i.itemId ? i : this.waitForItem(i.itemId, poll))));
    const byId = new Map<string | undefined, EvalItem>([...graded, ...finished].map((i) => [i.itemId, i]));
    const items = submitted.map((i) => byId.get(i.itemId) ?? i);
    const listed = new Set(submitted.map((i) => i.itemId));
    for (const i of graded) if (!listed.has(i.itemId)) items.push(i);
    return { job, items };
  }

  /**
   * Runs the attack simulator against a target and (by default) waits for the scorecard.
   */
  simulate(opts: SimulateOptions & { wait?: true }): Promise<Simulation>;
  simulate(opts: SimulateOptions & { wait: false }): Promise<FirewallSimulationStartResponse>;
  async simulate(opts: SimulateOptions): Promise<Simulation | FirewallSimulationStartResponse> {
    const body: FirewallSimulationRequest & { languages?: string[]; multiTurn?: boolean } = {};
    const t = opts.target;
    if ('agentId' in t) body.agentId = t.agentId;
    else if ('url' in t) body.target = { method: 'POST', ...t };
    else if ('firewallId' in t) body.firewallId = t.firewallId;
    if (opts.firewallId) body.firewallId = opts.firewallId;
    if (opts.categories?.length) body.categories = opts.categories;
    if (opts.languages?.length) body.languages = opts.languages;
    if (opts.multiTurn !== undefined) body.multiTurn = opts.multiTurn;
    const started = await this.client.post<FirewallSimulationStartResponse>('/clients/aaf/simulations', body);
    if (opts.wait === false) return started;
    if (!started.simulationId) {
      throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return a simulationId.' });
    }
    return this.waitForSimulation(started.simulationId, opts.poll);
  }

  getSimulation(simulationId: string): Promise<Simulation> {
    return this.client.post<Simulation>('/clients/aaf/simulations/get', { simulationId });
  }

  /** Polls until the simulation completes or fails. */
  waitForSimulation(simulationId: string, poll?: PollOptions): Promise<Simulation> {
    return pollUntil(
      () => this.getSimulation(simulationId),
      (s) => s.status === 'COMPLETED' || s.status === 'FAILED',
      { intervalMs: 3000, timeoutMs: 30 * 60_000, ...poll },
      `simulation ${simulationId}`,
    );
  }
}
