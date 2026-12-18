/**
 * Test helper: `@autessa/firewall/testing`. Loads a folder of firewall cases written in YAML, and plays the server for
 * them, so an SDK or adapter can check what it does with each answer. It contains no cases. Needs the `yaml` package.
 *
 *   const suite = await loadScenarios('test/scenarios');
 *   for (const { scenario, step } of scenarioSteps(suite)) {
 *     const server = scenarioServer([scenarioAnswer(suite, scenario, step)]);
 *     const firewall = new Firewall({ apiKey: 'k:s', fetch: server.fetch });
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
  http?: number;
  httpNot?: number;
  has?: string[];
  fields?: Json;
  [key: string]: unknown;
}

/** One request and what must come of it. */
export interface ScenarioStep {
  /** The request body, with its `phase`. */
  send?: Json;
  /** Set for a challenge step: `challenge/start` or `challenge/verify`. */
  endpoint?: string;
  expect?: ScenarioExpectation;
  differs?: { path: string; until: string; expect: ScenarioExpectation }[];
  session?: { id: string; conversation: number };
  models?: Json;
  fails?: string[];
  waitSeconds?: number;
}

export interface Scenario {
  id: string;
  title: string;
  area: string;
  policy: string;
  paths: string[];
  steps: ScenarioStep[];
}

export interface ScenarioSuite {
  version: string;
  policies: Record<string, (Json & { mode?: string; safeReply?: string }) | null>;
  cases: Scenario[];
}

const FORMAT = 2;
const ACTIONS = ['ALLOW', 'FLAG', 'CHALLENGE', 'REQUIRE_APPROVAL', 'BLOCK'];
const STEP_WORDS = ['user', 'call', 'result', 'reply', 'tools', 'startChallenge', 'verify', 'request'] as const;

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
  if ('fails' in step) out.fails = asList(step['fails']).map(String);
  if ('expect' in step) out.expect = expectation(step['expect'], `${where} expect`);
  if ('differs' in step) {
    out.differs = asList(step['differs']).map((d) => {
      const { until, ...rest } = d as Json;
      const [path, value] = Object.entries(rest)[0]!;
      return { path, until: String(until), expect: expectation(value, `${where} differs`) };
    });
  }
  return Array.from({ length: Number(step['repeat'] ?? 1) }, () => structuredClone(out));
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
        policy: String(c['policy']),
        paths: asList(c['paths']).map(String),
        steps: asList(c['steps']).flatMap((s, i) => expandStep(s, `${where} step ${i + 1}`)),
      });
    }
  }
  return { version: String(suite['version']), policies: suite['policies'] as ScenarioSuite['policies'], cases };
}

/** What the step comes out as on the inspect API. */
export function scenarioExpectation(step: ScenarioStep): ScenarioExpectation | undefined {
  return step.differs?.find((d) => d.path === 'api')?.expect ?? step.expect;
}

/** Every step an SDK or adapter can check: an inspect request on the API path with a known action or refusal. */
export function scenarioSteps(suite: ScenarioSuite): { scenario: Scenario; step: ScenarioStep; index: number }[] {
  return suite.cases
    .filter((c) => c.paths.includes('api'))
    .flatMap((scenario) => scenario.steps.map((step, index) => ({ scenario, step, index })))
    .filter(({ step }) => {
      const e = scenarioExpectation(step);
      const refused = e?.http !== undefined && e.http >= 400;
      return !!step.send && !step.endpoint && !!e && (refused || (!!e.action && typeof step.send['phase'] === 'string'));
    });
}

export interface ScenarioAnswer {
  status: number;
  json: Json;
}

export interface ScenarioAnswerOptions {
  /** Leave `instructions` out, as a server that doesn't send them yet. Default false. */
  withoutInstructions?: boolean;
}

/** The safe reply the answers carry. */
export const SCENARIO_SAFE_REPLY = 'The safe reply of the test policy.';

/** The server's answer to a step, built from what the case expects and the published action table. */
export function scenarioAnswer(
  suite: ScenarioSuite,
  scenario: Scenario,
  step: ScenarioStep,
  options: ScenarioAnswerOptions = {},
): ScenarioAnswer {
  const e = scenarioExpectation(step) ?? {};
  if (e.http !== undefined && e.http >= 400) {
    return { status: e.http, json: { errors: ['Refused by the test server.'], ...(e.fields ?? {}) } };
  }
  const send = step.send ?? {};
  const action = e.action ?? 'ALLOW';
  const enforced = e.enforced ?? suite.policies[scenario.policy]?.mode === 'ENFORCE';
  const sent = (Array.isArray(send['tools']) ? send['tools'] : []) as { name?: string; server?: string }[];
  const json: Json = {
    action,
    enforced,
    reasons: e.reasons ?? [],
    safeReply: SCENARIO_SAFE_REPLY,
    ...(action === 'CHALLENGE'
      ? { challenge: { challengeId: 'ch_scenario', prompt: 'What is the word of the day?', methods: ['WORD_OF_DAY'] } }
      : {}),
    ...(action === 'ALLOW' ? {} : { eventId: 'evt_scenario' }),
    ...(send['phase'] === 'TOOL_DEFINITIONS' && action === 'BLOCK'
      ? { withheldTools: sent.map((t) => (t.server ? `${t.server}/${t.name}` : String(t.name))) }
      : {}),
    ...(e.fields ?? {}),
  };
  if (!options.withoutInstructions) json['instructions'] = instructions(String(send['phase']), json);
  return { status: 200, json };
}

function instructions(phase: string, answer: Json): Json[] {
  if (answer['enforced'] === false) return [{ type: 'pass' }];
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

/** A request the test server got. */
export interface ScenarioCall {
  path: string;
  body: Json;
}

/** A signed session id as the test server makes them. Not a real signature. */
export function scenarioSessionId(conversationId: string, subjectId = ''): string {
  return `aafs1.test.${encodeURIComponent(conversationId)}.${encodeURIComponent(subjectId)}`;
}

export type ScenarioReply = ScenarioAnswer | ((call: ScenarioCall) => ScenarioAnswer);

/**
 * A stand-in for Autessa: pass its `fetch` to the client. It starts sessions, passes every challenge, and gives each
 * inspect request the next of `answers`; with none left, or for a request `match` rejects, it answers ALLOW.
 */
export function scenarioServer(
  answers: readonly ScenarioReply[],
  options: { match?: (call: ScenarioCall) => boolean; verify?: Json } = {},
): { fetch: typeof fetch; calls: ScenarioCall[]; inspected: () => Json[] } {
  const queue = [...answers];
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
    if (call.path === '/clients/aaf/challenge/verify') return { status: 200, json: options.verify ?? { status: 'PASSED' } };
    if (call.path === '/clients/aaf/inspect' && queue.length > 0 && (options.match?.(call) ?? true)) {
      const next = queue.shift()!;
      return typeof next === 'function' ? next(call) : next;
    }
    return { status: 200, json: { action: 'ALLOW', enforced: true, instructions: [{ type: 'pass' }] } };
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
  };
}
