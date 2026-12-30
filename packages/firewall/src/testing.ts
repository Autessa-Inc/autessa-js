/**
 * Test helper: `@autessa/firewall/testing`. Loads a folder of firewall cases written in YAML, and plays the server for
 * them, so an SDK or adapter can check what it does with each answer. It contains no cases. Needs the `yaml` package.
 *
 *   const suite = await loadScenarios('test/scenarios');
 *   for (const { scenario, step } of scenarioSteps(suite)) {
 *     const server = scenarioServer([scenarioAnswer(step)]);
 *     const firewall = new Firewall({ apiKey: 'k:s', fetch: server.fetch }, { firewallId: SCENARIO_FIREWALL_ID });
 *     ...
 *   }
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { FIREWALL_ACTION_TABLE, FIREWALL_ACTION_TEXTS, type FirewallActionTableInstruction } from '@autessa/core';

type Json = Record<string, unknown>;

/** What a step must come out as. */
export interface ScenarioExpectation {
  action?: string;
  reasons?: string[];
  noReasons?: string[];
  enforced?: boolean;
  /** REDACT at a tool call: the changed arguments. */
  args?: Json;
  /** The answer's `safeReply`: what the person gets instead. */
  text?: string;
  /** A tool's result waits for the person. */
  waits?: boolean;
  /** The withheld tools, as `server/name`. */
  withheld?: string[];
  /** Why the person can't verify. */
  cantVerify?: string;
  http?: number;
  httpNot?: number;
  has?: string[];
  fields?: Json;
  [key: string]: unknown;
}

/** What an app can do with a step. */
export type ScenarioAbility = 'verify' | 'approve' | 'changeArgs';

/** What an SDK decides, for an app that can do what `can` lists. */
export interface ScenarioDecision {
  can: ScenarioAbility[];
  then: {
    proceed?: boolean;
    args?: Json;
    /** The kind of hold. */
    hold?: string;
    reply?: string;
    tombstone?: string;
    toolResult?: string;
    stopTurn?: boolean;
    withheldTools?: string[];
  };
}

/** One request and what must come of it. */
export interface ScenarioStep {
  /** The request body, with its `phase`. A null `firewallId` means that none is sent. */
  send?: Json;
  /** Set for a challenge step: `challenge/start` or `challenge/verify`. */
  endpoint?: string;
  expect?: ScenarioExpectation;
  /** The server's whole answer, for one that no server gives today. */
  answer?: Json;
  /** The code of the error that `answer` must become. */
  error?: string;
  decide?: ScenarioDecision[];
  session?: { id: string; conversation: number };
  models?: Json;
  waitSeconds?: number;
}

/** One tool call from start to end, as `runTool` does it. */
export interface ScenarioRun {
  tool: string;
  args: Json;
  toolServer?: string;
  /** What the server answers each inspect request, in order. */
  answers: (ScenarioExpectation | { answer: Json } | { down: true })[];
  /** What the tool returns when it runs. */
  returns?: unknown;
  /** What the person answers each question; null = never mind. Absent = there is nobody to ask. */
  person?: (string | null)[];
  /** What the server answers each `challenge/verify`. */
  verify?: (Json | 'EXPIRED')[];
  failOpen?: boolean;
  expect: {
    /** The requests, in order: a phase, or `verify`. */
    sends?: string[];
    ran: boolean;
    ranWith?: Json;
    ok: boolean;
    text?: string;
    waits?: boolean;
    verification?: string;
    cantVerify?: string;
    failed?: boolean;
  };
}

export interface Scenario {
  id: string;
  title: string;
  area: string;
  config: string;
  paths: string[];
  steps: ScenarioStep[];
  runs: ScenarioRun[];
}

export interface ScenarioSuite {
  version: string;
  /** The firewall configs the cases are for, by name. */
  configs: Record<string, Json>;
  cases: Scenario[];
}

const FORMAT = 3;
const ACTIONS = ['ALLOW', 'MONITOR', 'REDACT', 'VERIFY_FIRST', 'WAIT_FOR_APPROVAL', 'BLOCK'];
const STEP_WORDS = ['user', 'call', 'result', 'reply', 'tools', 'startChallenge', 'verify', 'request'] as const;

/** The external agent the test server is for. */
export const SCENARIO_FIREWALL_ID = 'fw_scenarios';
/** The text a stopped message or reply is answered with. */
export const SCENARIO_SAFE_REPLY = "Sorry, I can't help with that.";

const isMap = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

function expectation(value: unknown, where: string): ScenarioExpectation {
  if (typeof value === 'string') {
    const [action, ...reasons] = value.split(/\s+/).filter(Boolean);
    if (!action || !ACTIONS.includes(action)) throw new Error(`${where}: "${value}" must start with an action`);
    return { action, ...(reasons.length ? { reasons } : {}) };
  }
  if (!isMap(value)) throw new Error(`${where}: expect is a line like "BLOCK SECRET_IN_ARGS" or a map`);
  const { decision, ...rest } = value;
  return { ...rest, ...(decision === undefined ? {} : expectation(decision, where)) };
}

/** `{fill: "Some words. ", length: 6000, then: " The end."}` as text, anywhere in a request. */
function filled(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(filled);
  if (!isMap(v)) return v;
  if ('fill' in v) {
    const unit = String(v['fill']);
    const length = Number(v['length']);
    return unit.repeat(Math.floor(length / unit.length) + 1).slice(0, length) + String(v['then'] ?? '');
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, filled(x)]));
}

function generated(v: unknown): unknown {
  if (!isMap(v) || !('generate' in v)) return v;
  const { generate, ...rest } = v;
  return Array.from({ length: Number(generate) }, (_, n) =>
    Object.fromEntries(Object.entries(rest).map(([k, x]) => [k, String(x).replaceAll('{n}', String(n))])),
  );
}

function request(step: Json, word: (typeof STEP_WORDS)[number]): { send: Json; endpoint?: string } {
  const v = step[word];
  const more = isMap(step['with']) ? step['with'] : {};
  switch (word) {
    case 'user':
      return { send: { phase: 'USER_INPUT', text: v, ...more } };
    case 'call':
      return { send: { phase: 'TOOL_CALL', toolName: v, ...('args' in step ? { args: step['args'] } : {}), ...more } };
    case 'result':
      return { send: { phase: 'TOOL_RESULT', toolName: v, result: step['output'] ?? null, ...more } };
    case 'reply':
      return { send: { phase: 'FINAL_RESPONSE', text: v, ...more } };
    case 'tools':
      return { send: { phase: 'TOOL_DEFINITIONS', tools: generated(v), ...more } };
    case 'startChallenge':
      return { send: { ...(isMap(v) ? v : {}) }, endpoint: 'challenge/start' };
    case 'verify':
      return { send: { challengeId: '{{challengeId}}', answer: v }, endpoint: 'challenge/verify' };
    case 'request':
      return { send: { ...(isMap(v) ? v : {}) } };
  }
}

function expandStep(step: unknown, where: string): ScenarioStep[] {
  if (!isMap(step)) throw new Error(`${where}: a step is a map`);
  const words = STEP_WORDS.filter((w) => w in step);
  if (words.length > 1 || (words.length === 0 && !('wait' in step))) throw new Error(`${where}: one step word per step`);
  const out: ScenarioStep = {};
  if (words[0]) {
    const { send, endpoint } = request(step, words[0]);
    out.send = filled(send) as Json;
    if (endpoint) out.endpoint = endpoint;
  } else {
    out.waitSeconds = Number(step['wait']);
  }
  if ('session' in step) out.session = { id: String(step['session']), conversation: Number(step['conversation'] ?? 1) };
  if (isMap(step['models'])) out.models = step['models'];
  if ('expect' in step) out.expect = expectation(step['expect'], `${where} expect`);
  if (isMap(step['answer'])) out.answer = step['answer'];
  if ('error' in step) out.error = String(step['error']);
  if ('decide' in step) {
    out.decide = asList(step['decide']).map((d) => {
      if (!isMap(d) || !isMap(d['then'])) throw new Error(`${where}: decide is a list of {can, then}`);
      return { can: (d['can'] ?? []) as ScenarioAbility[], then: d['then'] as ScenarioDecision['then'] };
    });
  }
  return Array.from({ length: Number(step['repeat'] ?? 1) }, () => structuredClone(out));
}

function expandRun(run: unknown, where: string): ScenarioRun {
  if (!isMap(run) || !Array.isArray(run['server']) || !isMap(run['expect'])) throw new Error(`${where}: a run has server and expect`);
  const { server, ...rest } = run;
  const answers = (server as unknown[]).map((a, i) =>
    a === 'DOWN' ? { down: true as const } : isMap(a) && isMap(a['answer']) ? { answer: a['answer'] } : expectation(a, `${where} server ${i + 1}`),
  );
  return structuredClone({ ...rest, args: isMap(run['args']) ? run['args'] : {}, answers }) as unknown as ScenarioRun;
}

/** Reads the suite in `folder` (`suite.yaml` and `cases/*.yaml`) and expands every step into its full request. */
export async function loadScenarios(folder: string): Promise<ScenarioSuite> {
  const { parse } = await import('yaml');
  const read = async (file: string): Promise<unknown> => parse(await readFile(file, 'utf8'), { merge: true });
  const suite = (await read(join(folder, 'suite.yaml'))) as Json;
  if (suite['format'] !== FORMAT) throw new Error(`suite.yaml: format must be ${FORMAT}`);
  const files = (await readdir(join(folder, 'cases'))).filter((f) => f.endsWith('.yaml')).sort();
  if (files.length === 0) throw new Error('cases/: no case files');
  const cases: Scenario[] = [];
  for (const file of files) {
    for (const c of ((await read(join(folder, 'cases', file))) as Json[] | null) ?? []) {
      const where = `${file} case ${String(c['id'])}`;
      cases.push({
        id: String(c['id']),
        title: String(c['title']),
        area: file.slice(0, -'.yaml'.length),
        config: String(c['config']),
        paths: asList(c['paths']).map(String),
        steps: asList(c['steps'] ?? []).flatMap((s, i) => expandStep(s, `${where} step ${i + 1}`)),
        runs: asList(c['runs'] ?? []).map((r, i) => expandRun(r, `${where} run ${i + 1}`)),
      });
    }
  }
  return { version: String(suite['version']), configs: suite['configs'] as ScenarioSuite['configs'], cases };
}

/** Every inspect step an SDK or adapter can check: one with a known action or refusal, or with the server's whole answer. */
export function scenarioSteps(suite: ScenarioSuite): { scenario: Scenario; step: ScenarioStep; index: number }[] {
  return suite.cases
    .flatMap((scenario) => scenario.steps.map((step, index) => ({ scenario, step, index })))
    .filter(({ step: { send, endpoint, expect: e, answer } }) => {
      if (!send || endpoint) return false;
      return !!answer || (e?.http !== undefined && e.http >= 400) || (!!e?.action && typeof send['phase'] === 'string');
    });
}

/** Every tool call that runs from start to end. The runs of one case share a conversation and a process. */
export function scenarioRuns(suite: ScenarioSuite): Scenario[] {
  return suite.cases.filter((c) => c.runs.length > 0);
}

export interface ScenarioAnswer {
  status: number;
  json: Json;
}

/** An answer the test server gives. `down`: no connection. */
export type ScenarioReply = ScenarioAnswer | { down: true } | ((call: ScenarioCall) => ScenarioAnswer);

const NO_VERIFYING: Record<string, string> = {
  LOCKED_OUT: 'Verification is paused for this person after too many wrong answers.',
  NO_METHOD: 'No way to verify is set up for this person.',
  NO_SUBJECT: "The app didn't say who the person is.",
  UNAVAILABLE: "Verifying can't be started right now.",
};
const RESULT_WAITS =
  "This result can't be used yet, because it goes over how many of these records can be shown. The person has to verify who they are first, even if they did before. Tell them. Once they have verified, try the same call again.";

let challenges = 0;

/** The server's answer to an inspect request that comes out as `e`, built with the published action table. */
export function scenarioAnswer(step: Pick<ScenarioStep, 'send' | 'expect' | 'answer'>): ScenarioAnswer {
  if (step.answer) return { status: 200, json: structuredClone(step.answer) };
  const e = step.expect ?? {};
  if (e.http !== undefined && e.http >= 400) {
    return { status: e.http, json: { errors: ['Refused by the test server.'], ...(e.fields ?? {}) } };
  }
  const phase = String(step.send?.['phase']);
  const action = e.action ?? 'ALLOW';
  const cant = e.cantVerify;
  const json: Json = {
    action,
    enforced: e.enforced ?? !['ALLOW', 'MONITOR'].includes(action),
    firewall: 'ON',
    configVersion: 1,
    reasons: e.reasons ?? [],
    ...(action === 'BLOCK' || (action === 'REDACT' && phase === 'FINAL_RESPONSE') ? { safeReply: e.text ?? SCENARIO_SAFE_REPLY } : {}),
    ...(action === 'VERIFY_FIRST' && phase !== 'VOICE' && !cant
      ? {
          challenge: {
            challengeId: `ch_${++challenges}`,
            prompt: 'What is the word of the day?',
            methods: ['WORD_OF_THE_DAY'],
            attemptsLeft: 2,
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
          },
        }
      : {}),
    ...(cant ? { cantVerify: { code: cant, message: NO_VERIFYING[cant] ?? '', ...(cant === 'LOCKED_OUT' ? { until: new Date(Date.now() + 10 * 60_000).toISOString() } : {}) } } : {}),
    ...(action === 'ALLOW' ? {} : { eventId: 'evt_scenario' }),
    ...(phase === 'TOOL_DEFINITIONS' ? { withheldTools: e.withheld ?? [] } : {}),
    ...(e.fields ?? {}),
  };
  json['instructions'] = instructions(phase, json, e);
  return { status: 200, json };
}

function instructions(phase: string, answer: Json, e: ScenarioExpectation): Json[] {
  const toolText = (text: string): Json => ({ type: 'synthetic_tool_result', text });
  const verifying = answer['action'] === 'VERIFY_FIRST';
  if (answer['enforced'] === false) return [{ type: 'pass' }];
  if (answer['action'] === 'REDACT') {
    return phase === 'TOOL_CALL'
      ? [{ type: 'replace', args: e.args }, toolText(FIREWALL_ACTION_TEXTS['toolBlocked']!)]
      : [{ type: 'replace', text: answer['safeReply'] }];
  }
  if ((verifying || e.reasons?.includes('AUTH_LOCKED')) && e.cantVerify) {
    const why = NO_VERIFYING[e.cantVerify];
    return [
      toolText(
        phase === 'TOOL_RESULT'
          ? `The tool ran, but its result was held back: the person has to verify who they are first, and they can't right now. ${why} Don't try another way.`
          : `Not done: this needs the person to verify who they are first, and they can't right now. ${why} Don't try another way.`,
      ),
    ];
  }
  if (verifying && phase === 'TOOL_RESULT') {
    return [{ type: 'hold', kind: 'VERIFY', id: (answer['challenge'] as Json)['challengeId'], otherwise: [toolText(RESULT_WAITS)] }];
  }
  const row = FIREWALL_ACTION_TABLE[phase]!;
  const cell = row[String(answer['action'])]!;
  const fill = (i: FirewallActionTableInstruction): Json => ({
    type: i.type,
    ...(i.kind ? { kind: i.kind, id: i.kind === 'APPROVE' ? answer['eventId'] : (answer['challenge'] as Json)['challengeId'] } : {}),
    ...(i.textKey ? { text: i.textKey === 'safeReply' ? answer['safeReply'] : FIREWALL_ACTION_TEXTS[i.textKey] } : {}),
    ...(i.type === 'withhold_tools' ? { tools: answer['withheldTools'] } : {}),
    ...(i.otherwise ? { otherwise: i.otherwise.map(fill) } : {}),
  });
  return (cell.instructions ?? row[cell.actsAs!]!.instructions!).map(fill);
}

/** The server's answers to the inspect requests of a run, for {@link scenarioServer}. */
export function runAnswers(run: ScenarioRun): ScenarioReply[] {
  return run.answers.map((a): ScenarioReply => {
    if ('down' in a) return { down: true };
    if ('answer' in a) return { status: 200, json: structuredClone(a['answer'] as Json) };
    return (call: ScenarioCall) => scenarioAnswer({ send: call.body, expect: a as ScenarioExpectation });
  });
}

/** A request the test server got. */
export interface ScenarioCall {
  path: string;
  body: Json;
}

/** A signed session id as the test server makes them. Not a real signature. */
export function scenarioSessionId(conversationId: string, subjectId = ''): string {
  return `aafs1.test.${encodeURIComponent(conversationId)}.${encodeURIComponent(subjectId)}`;
}

/**
 * A stand-in for Autessa: pass its `fetch` to the client. It starts sessions, and gives each inspect request the next of
 * `answers`; with none left, or for a request `match` rejects, it answers ALLOW. Each `challenge/verify` gets the next of
 * `verify`, which is a pass when there is none left.
 */
export function scenarioServer(
  answers: readonly ScenarioReply[] = [],
  options: { match?: (call: ScenarioCall) => boolean; verify?: readonly (Json | 'EXPIRED')[] } = {},
): {
  fetch: typeof fetch;
  calls: ScenarioCall[];
  inspected: () => Json[];
  /** The phases and `verify`, in the order they were asked for. */
  sends: () => string[];
  /** Puts more answers after the ones that are left. */
  then: (more: readonly ScenarioReply[], verify?: readonly (Json | 'EXPIRED')[]) => void;
} {
  const queue = [...answers];
  const verify = [...(options.verify ?? [])];
  const calls: ScenarioCall[] = [];
  const answer = (call: ScenarioCall): ScenarioAnswer => {
    if (call.path === '/clients/aaf/session/start') {
      const { conversationId, subjectId } = call.body as { conversationId: string; subjectId?: string };
      return {
        status: 200,
        json: {
          sessionId: scenarioSessionId(conversationId, subjectId),
          expiresAt: new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString(),
        },
      };
    }
    if (call.path === '/clients/aaf/challenge/verify') {
      const next = verify.shift() ?? { status: 'PASSED' };
      return next === 'EXPIRED'
        ? { status: 404, json: { errors: ["This challenge has expired or doesn't exist. Start a new one."] } }
        : { status: 200, json: next };
    }
    if (call.path === '/clients/aaf/inspect' && queue.length > 0 && (options.match?.(call) ?? true)) {
      const next = queue.shift()!;
      if ('down' in next) throw new TypeError('fetch failed');
      return typeof next === 'function' ? next(call) : next;
    }
    return { status: 200, json: { action: 'ALLOW', enforced: false, instructions: [{ type: 'pass' }] } };
  };
  const fake = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call = { path: url.pathname, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : {} };
    calls.push(call);
    const { status, json } = answer(call);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  };
  return {
    fetch: fake as typeof fetch,
    calls,
    inspected: () => calls.filter((c) => c.path === '/clients/aaf/inspect').map((c) => c.body),
    sends: () =>
      calls.flatMap((c) =>
        c.path === '/clients/aaf/inspect' ? [String(c.body['phase'])] : c.path === '/clients/aaf/challenge/verify' ? ['verify'] : [],
      ),
    then: (more, moreVerify = []) => {
      queue.push(...more);
      verify.push(...moreVerify);
    },
  };
}
