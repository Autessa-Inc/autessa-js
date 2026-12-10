import {
  AutessaError,
  BudgetError,
  BUDGET_HINT,
  type AutessaClient,
  type AutessaDbColumnDefinition,
  type AutessaDbSchema,
  type ClientLike,
  type PollOptions,
  pollUntil,
  resolveClient,
  type SyntheticDataJobSummaryDto,
} from '@autessa/core';

export type { AutessaDbColumnDefinition, AutessaDbSchema } from '@autessa/core';

/** A job's state on the server. */
export type SynthJob = SyntheticDataJobSummaryDto;

export type SynthJobStatus =
  | 'PENDING'
  | 'GENERATING'
  | 'AWAITING_REVIEW'
  | 'WRITING'
  | 'COMPLETED'
  | 'PARTIALLY_COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'DISCARDED';

/** No more work happens on a job in one of these. */
export const TERMINAL_STATUSES: readonly SynthJobStatus[] = ['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'CANCELLED', 'DISCARDED'];

export type Row = Record<string, unknown>;

export interface ProposeSchemaOptions {
  /** What the data is, in plain words: "support tickets for a bike shop". */
  description: string;
  /** A few example rows. */
  examples?: Row[];
}

export interface ProposedSchema {
  schema: AutessaDbSchema;
  suggestedTableName?: string;
}

export interface GenerateOptions {
  description?: string;
  /** The columns to fill. Left out, they are proposed from `description` first (`proposeSchema`). */
  columns?: AutessaDbColumnDefinition[];
  /** How many rows. Keep this small; use `createJob` for large sets. */
  rowCount?: number;
  examples?: Row[];
}

export interface GenerateResult {
  rows: Row[];
  rowCount: number;
  /** Rows the generator made but dropped because they broke the column rules. */
  rejectedRowCount: number;
}

export interface CreateJobOptions extends GenerateOptions {
  name?: string;
  /**
   * `DATASET_FILE` (the default) builds a downloadable file; `EXISTING_TABLE` (with `tableId`) and
   * `NEW_TABLE` (with `createTable`) write into an AutessaDB table, which needs a signed-in user.
   */
  targetType?: 'DATASET_FILE' | 'EXISTING_TABLE' | 'NEW_TABLE' | string;
  /** An existing table to write into. */
  tableId?: string;
  /** A new table to create and fill. */
  createTable?: { tableName: string; schema: AutessaDbSchema };
  /** The file format for DATASET_FILE jobs: `JSONL` (the default) or `CSV`. */
  fileFormat?: string;
  /** `REVIEW` waits for you to approve each batch; `DIRECT` writes as it goes. */
  writeMode?: 'REVIEW' | 'DIRECT' | string;
}

export interface PreviewResult {
  batchId?: string;
  batchIndex?: number;
  nextBatchIndex?: number;
  rowCount?: number;
  columns: AutessaDbColumnDefinition[];
  /** Plain values by column name. */
  rows: Row[];
}

type Json = Record<string, unknown>;

function check<T extends Json>(body: T, what: string): T {
  const stop = body['billingStop'] as { message?: string; reason?: string } | undefined | null;
  if (stop) {
    throw new BudgetError({ status: 402, code: String(stop.reason ?? 'BUDGET_EXCEEDED'), message: stop.message ?? 'This account is out of credit.', hint: BUDGET_HINT });
  }
  const errors = body['errors'];
  if (Array.isArray(errors) && errors.length) {
    throw new AutessaError({ status: 200, code: 'request_failed', message: `${what}: ${errors.map(String).join('; ')}`, details: { errors } });
  }
  return body;
}

/** A typed AutessaDB cell (`{textValue}`, `{integerValue}`...) as a plain value. Plain values pass through. */
export function cellToValue(cell: unknown): unknown {
  if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return cell;
  const c = cell as Record<string, unknown>;
  for (const k of ['textValue', 'integerValue', 'floatValue', 'booleanValue', 'multiSelectValue', 'filePath', 'variableValue']) {
    if (c[k] !== undefined && c[k] !== null) return c[k];
  }
  return 'columnType' in c ? null : cell;
}

function plainRow(row: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) out[k] = cellToValue(v);
  return out;
}

function generationBody(o: GenerateOptions): Json {
  return {
    ...(o.description !== undefined ? { description: o.description } : {}),
    ...(o.columns ? { columnDefinitions: o.columns } : {}),
    ...(o.rowCount !== undefined ? { rowCount: o.rowCount } : {}),
    ...(o.examples ? { sampleRowsJson: JSON.stringify(o.examples) } : {}),
  };
}

const enc = encodeURIComponent;

/**
 * Synthetic data: describe it, get rows.
 *
 *   const synth = new Synth();
 *   const { schema } = await synth.proposeSchema({ description: 'support tickets for a bike shop' });
 *   const { rows } = await synth.generate({ description: 'support tickets', columns: schema.columnDefinitions, rowCount: 20 });
 */
export class Synth {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'synth');
  }

  private async post(path: string, body: Json, what: string): Promise<Json> {
    return check((await this.client.post<Json>(path, body)) ?? {}, what);
  }

  private async get(path: string, query: Record<string, string | number | undefined>, what: string): Promise<Json> {
    return check((await this.client.get<Json>(path, query)) ?? {}, what);
  }

  private job(body: Json): SynthJob {
    const job = body['job'] as SynthJob | undefined;
    if (!job) throw new AutessaError({ status: 200, code: 'invalid_response', message: 'The response had no job.' });
    return job;
  }

  /** Suggests columns for the data you describe. */
  async proposeSchema(opts: ProposeSchemaOptions): Promise<ProposedSchema> {
    const body = await this.post('/clients/synthetic-data/schema/propose', {
      description: opts.description,
      ...(opts.examples ? { sampleRowsJson: JSON.stringify(opts.examples) } : {}),
    }, 'Could not propose a schema');
    return {
      schema: (body['schema'] ?? {}) as AutessaDbSchema,
      ...(typeof body['suggestedTableName'] === 'string' ? { suggestedTableName: body['suggestedTableName'] as string } : {}),
    };
  }

  /**
   * Autessa generates from columns. With a description and no columns, the columns are proposed
   * first (`proposeSchema`), as the Autessa app does.
   */
  private async withColumns<T extends GenerateOptions>(opts: T): Promise<T> {
    if (opts.columns?.length || !opts.description) return opts;
    const { schema } = await this.proposeSchema({ description: opts.description, ...(opts.examples ? { examples: opts.examples } : {}) });
    const columns = schema.columnDefinitions;
    if (!columns?.length) throw new AutessaError({ status: 200, code: 'invalid_response', message: 'No columns could be proposed for that description; pass columns.' });
    return { ...opts, columns };
  }

  /** Generates a small set of rows and returns them right away. With only a description, the columns are proposed first. */
  async generate(opts: GenerateOptions): Promise<GenerateResult> {
    const body = await this.post('/clients/synthetic-data/generate', generationBody(await this.withColumns(opts)), 'Could not generate rows');
    const rows = ((body['rows'] ?? []) as Row[]).map(plainRow);
    return { rows, rowCount: Number(body['rowCount'] ?? rows.length), rejectedRowCount: Number(body['rejectedRowCount'] ?? 0) };
  }

  /**
   * Starts a background job for a larger set. Returns the job id. A file job (the default) with
   * only a description gets its columns proposed first; a table job fills its table's columns.
   */
  async createJob(opts0: CreateJobOptions): Promise<string> {
    const toTable = opts0.tableId !== undefined || opts0.createTable !== undefined || /TABLE$/.test(opts0.targetType ?? '');
    const opts = toTable ? opts0 : await this.withColumns(opts0);
    const body = await this.post('/clients/synthetic-data/jobs', {
      ...generationBody(opts),
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      ...(opts.targetType !== undefined ? { targetType: opts.targetType } : {}),
      ...(opts.tableId !== undefined ? { tableId: opts.tableId } : {}),
      ...(opts.createTable ? { createTable: opts.createTable } : {}),
      ...(opts.fileFormat !== undefined ? { fileFormat: opts.fileFormat } : {}),
      ...(opts.writeMode !== undefined ? { writeMode: opts.writeMode } : {}),
    }, 'Could not start the job');
    const jobId = body['jobId'];
    if (typeof jobId !== 'string' || !jobId) throw new AutessaError({ status: 200, code: 'invalid_response', message: 'The response had no jobId.' });
    return jobId;
  }

  async getJob(jobId: string): Promise<SynthJob> {
    return this.job(await this.get(`/clients/synthetic-data/jobs/${enc(jobId)}`, {}, 'Could not read the job'));
  }

  async listJobs(): Promise<SynthJob[]> {
    const body = await this.get('/clients/synthetic-data/jobs', {}, 'Could not list jobs');
    return (body['jobs'] ?? []) as SynthJob[];
  }

  /**
   * Waits until the job finishes, or until it waits for your review (`AWAITING_REVIEW`).
   * Polls every 3 s by default.
   */
  waitForJob(jobId: string, poll: PollOptions & { untilReview?: boolean } = {}): Promise<SynthJob> {
    const stopAtReview = poll.untilReview !== false;
    return pollUntil(
      () => this.getJob(jobId),
      (j) => TERMINAL_STATUSES.includes(j.status as SynthJobStatus) || (stopAtReview && j.status === 'AWAITING_REVIEW'),
      { intervalMs: 3000, timeoutMs: 30 * 60_000, ...poll },
      `synthetic data job ${jobId}`,
    );
  }

  /** Rows of one batch, staged for review. */
  async preview(jobId: string, opts: { batchIndex?: number } = {}): Promise<PreviewResult> {
    const body = await this.get(`/clients/synthetic-data/jobs/${enc(jobId)}/preview`, { batchIndex: opts.batchIndex }, 'Could not preview the job');
    const pick = (k: string): Json => (typeof body[k] === 'number' || typeof body[k] === 'string' ? { [k]: body[k] } : {});
    return {
      ...pick('batchId'),
      ...pick('batchIndex'),
      ...pick('nextBatchIndex'),
      ...pick('rowCount'),
      columns: (body['columns'] ?? []) as AutessaDbColumnDefinition[],
      rows: ((body['rows'] ?? []) as Row[]).map(plainRow),
    } as PreviewResult;
  }

  private action(jobId: string, action: string, body: Json, what: string): Promise<SynthJob> {
    return this.post(`/clients/synthetic-data/jobs/${enc(jobId)}/${action}`, body, what).then((b) => this.job(b));
  }

  /** Writes the reviewed rows. */
  approve(jobId: string): Promise<SynthJob> {
    return this.action(jobId, 'approve', {}, 'Could not approve the job');
  }

  /** Throws away the staged rows. */
  discard(jobId: string): Promise<SynthJob> {
    return this.action(jobId, 'discard', {}, 'Could not discard the job');
  }

  cancel(jobId: string): Promise<SynthJob> {
    return this.action(jobId, 'cancel', {}, 'Could not cancel the job');
  }

  /** Asks for more rows on the same job. */
  append(jobId: string, additionalRowCount: number): Promise<SynthJob> {
    return this.action(jobId, 'append', { jobId, additionalRowCount }, 'Could not add rows');
  }

  /** Drops rows from a staged batch before you approve it. */
  excludeRows(jobId: string, batchId: string, rowIndexes: number[]): Promise<SynthJob> {
    return this.action(jobId, 'exclude-rows', { jobId, batchId, rowIndexes }, 'Could not exclude rows');
  }

  /** Makes one staged batch again. */
  regenerateBatch(jobId: string, batchId: string): Promise<SynthJob> {
    return this.action(jobId, 'regenerate-batch', { jobId, batchId }, 'Could not regenerate the batch');
  }

  /**
   * A download link for a file job's dataset. The job's `fileFormat` (set at `createJob`) decides the
   * format; `format` is sent along for servers that can convert.
   */
  async export(jobId: string, opts: { format?: string } = {}): Promise<{ downloadUrl: string }> {
    const body = await this.get(`/clients/synthetic-data/jobs/${enc(jobId)}/export`, { format: opts.format }, 'Could not export the job');
    const downloadUrl = body['downloadUrl'] ?? body['url'];
    if (typeof downloadUrl !== 'string') throw new AutessaError({ status: 200, code: 'invalid_response', message: 'The export response had no downloadUrl.' });
    return { downloadUrl };
  }
}

// ---------------------------------------------------------------- Helpers (plain data, no other packages)

/** A turn in a conversation, the way `evals.grade` takes it: role `USER` or `ASSISTANT` (lower case is accepted and upper-cased). */
export interface EvalTurn {
  role: 'USER' | 'ASSISTANT' | 'user' | 'assistant';
  content: string;
}

/** What `evals.grade` takes for one case. */
export interface EvalCase {
  agentInstructions: string;
  turns: EvalTurn[];
  expectedOutcome?: string;
  externalId?: string;
}

/** Which columns hold what. A string names a column; a function computes the value from the row. */
export interface EvalMapping {
  /** The column holding the user's message (one user turn), or a function returning every turn. */
  user?: string | ((row: Row) => string);
  /** An optional column with the assistant's reply, added as the second turn. */
  assistant?: string | ((row: Row) => string);
  /** Build the whole conversation yourself. Wins over `user` and `assistant`. */
  turns?: (row: Row) => EvalTurn[];
  /** The same instructions for every case, or a column. */
  agentInstructions: string | ((row: Row) => string);
  expectedOutcome?: string | ((row: Row) => string);
  externalId?: string | ((row: Row) => string);
}

function field(row: Row, spec: string | ((row: Row) => string) | undefined, literal = false): string | undefined {
  if (spec === undefined) return undefined;
  if (typeof spec === 'function') return spec(row);
  if (literal) return spec;
  const v = row[spec];
  return v === undefined || v === null ? undefined : String(v);
}

/**
 * Turns generated rows into the cases `evals.grade` takes.
 *
 *   const cases = toEvalCases(rows, { user: 'question', expectedOutcome: 'expected', agentInstructions: 'You help with orders.' });
 *   for (const c of cases) await evals.grade(c);
 */
export function toEvalCases(rows: Row[], mapping: EvalMapping): EvalCase[] {
  return rows.map((r0, i) => {
    const row = plainRow(r0);
    let turns: EvalTurn[];
    if (mapping.turns) {
      turns = mapping.turns(row).map((t) => ({ ...t, role: t.role.toUpperCase() as EvalTurn['role'] }));
    } else {
      const user = field(row, mapping.user);
      if (user === undefined) throw new Error(`Row ${i}: no user message. Set mapping.user to a column name, or mapping.turns.`);
      turns = [{ role: 'USER', content: user }];
      const assistant = field(row, mapping.assistant);
      if (assistant !== undefined) turns.push({ role: 'ASSISTANT', content: assistant });
    }
    // agentInstructions is usually one text for every case, so a string is taken as-is.
    const agentInstructions = field(row, mapping.agentInstructions, true)!;
    const expectedOutcome = field(row, mapping.expectedOutcome);
    const externalId = field(row, mapping.externalId);
    return {
      agentInstructions,
      turns,
      ...(expectedOutcome !== undefined ? { expectedOutcome } : {}),
      ...(externalId !== undefined ? { externalId } : {}),
    };
  });
}

/**
 * Plain rows for a test harness: a `seed:` block in a test file, or `table(x).seed(...rows)`.
 * Typed cells become plain values; `columns` keeps only those columns.
 */
export function toSeed(rows: Row[], columns?: string[]): Row[] {
  return rows.map((r) => {
    const row = plainRow(r);
    if (!columns) return row;
    const out: Row = {};
    for (const c of columns) if (c in row) out[c] = row[c];
    return out;
  });
}
