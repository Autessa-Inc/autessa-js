/**
 * The shared test-case format: the same YAML or JSON file runs in TypeScript, Python and Java.
 * Each case starts from empty tables; a file's `seed`, `stubs` and `clock` apply to all its cases.
 */
import type { ModelMode } from './agent';
import type { Backend, RunResult, Stub, StubKind } from './backend';
import type { Json } from './db';

export interface CaseResult {
  name: string;
  ok: boolean;
  failures: string[];
}

export interface FileResult {
  file: string;
  name: string;
  cases: CaseResult[];
}

const FILE_KEYS = ['name', 'clock', 'as', 'seed', 'bank', 'stubs', 'models', 'cases'];
const CASE_KEYS = ['name', 'clock', 'seed', 'bank', 'stubs', 'models', 'run', 'as', 'inputs', 'advance', 'expect', 'steps', 'skip'];
const STEP_KEYS = ['run', 'inputs', 'as', 'advance', 'clock', 'seed', 'expect'];
const EXPECT_KEYS = ['ok', 'response', 'responseText', 'error', 'rows', 'calls', 'changes', 'logs'];
const STUB_KINDS: Record<string, StubKind> = { llm: 'llm', agents: 'agent', http: 'http', sms: 'sms', email: 'email', tools: 'tool', sdk: 'sdk', helpers: 'helper' };

function unknownKeys(o: Json, allowed: string[], where: string): void {
  for (const k of Object.keys(o ?? {})) {
    if (!allowed.includes(k)) throw new Error(`${where}: unknown key "${k}". Expected one of: ${allowed.join(', ')}.`);
  }
}

/** Why `actual` doesn't match `expected`, or null. Objects match on the keys given; arrays match item by item. */
export function mismatch(expected: Json, actual: Json, path: string): string | null {
  if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
    if ('$any' in expected) return actual === undefined ? `${path}: expected a value` : null;
    if ('$absent' in expected) return actual === undefined || actual === null ? null : `${path}: expected nothing, got ${JSON.stringify(actual)}`;
    if ('$contains' in expected) return String(actual).includes(String(expected.$contains)) ? null : `${path}: expected text containing ${JSON.stringify(expected.$contains)}, got ${JSON.stringify(actual)}`;
    if ('$matches' in expected) return new RegExp(String(expected.$matches)).test(String(actual)) ? null : `${path}: expected a match for /${expected.$matches}/, got ${JSON.stringify(actual)}`;
    if ('$gte' in expected) return Number(actual) >= Number(expected.$gte) ? null : `${path}: expected at least ${expected.$gte}, got ${JSON.stringify(actual)}`;
    if ('$lte' in expected) return Number(actual) <= Number(expected.$lte) ? null : `${path}: expected at most ${expected.$lte}, got ${JSON.stringify(actual)}`;
    if (actual === null || typeof actual !== 'object') return `${path}: expected an object, got ${JSON.stringify(actual)}`;
    for (const k of Object.keys(expected)) {
      const m = mismatch(expected[k], actual[k], `${path}.${k}`);
      if (m) return m;
    }
    return null;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected a list, got ${JSON.stringify(actual)}`;
    if (actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${actual.length}`;
    for (let i = 0; i < expected.length; i++) {
      const m = mismatch(expected[i], actual[i], `${path}[${i}]`);
      if (m) return m;
    }
    return null;
  }
  return expected === actual || (expected === null && actual === undefined) ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

/** `{count, contains, none, equals}` over a list of records. */
function checkList(list: Json[], spec: Json, where: string, out: string[]): void {
  if (Array.isArray(spec)) spec = { equals: spec };
  if (typeof spec === 'number') spec = { count: spec };
  unknownKeys(spec, ['count', 'contains', 'none', 'equals', 'where'], where);
  const rows = spec.where ? list.filter((r) => mismatch(spec.where, r, '') === null) : list;
  if (spec.count !== undefined && rows.length !== spec.count) out.push(`${where}: expected ${spec.count}, got ${rows.length}`);
  for (const want of spec.contains ?? []) {
    if (!rows.some((r) => mismatch(want, r, '') === null)) out.push(`${where}: nothing matches ${JSON.stringify(want)}. Got ${JSON.stringify(rows).slice(0, 400)}`);
  }
  for (const not of spec.none ?? []) {
    if (rows.some((r) => mismatch(not, r, '') === null)) out.push(`${where}: expected nothing matching ${JSON.stringify(not)}`);
  }
  if (spec.equals) {
    const m = mismatch(spec.equals, rows, where);
    if (m) out.push(m);
  }
}

function checkExpect(b: Backend, r: RunResult, e: Json, out: string[]): void {
  e = e ?? {};
  unknownKeys(e, EXPECT_KEYS, 'expect');
  const wantOk = e.ok ?? e.error === undefined;
  if (r.ok !== wantOk) out.push(wantOk ? `the tool failed: ${r.error}` : 'expected the tool to fail, but it succeeded');
  if (e.error !== undefined) {
    const spec = typeof e.error === 'string' ? { contains: e.error } : e.error;
    if (spec.category !== undefined && spec.category !== r.errorCategory) out.push(`error category: expected ${spec.category}, got ${r.errorCategory}`);
    if (spec.contains !== undefined && !String(r.error ?? '').includes(String(spec.contains))) out.push(`error: expected text containing ${JSON.stringify(spec.contains)}, got ${JSON.stringify(r.error)}`);
  }
  if (e.responseText !== undefined) {
    const m = mismatch(e.responseText, r.response, 'responseText');
    if (m) out.push(m);
  }
  if (e.response !== undefined) {
    const m = mismatch(e.response, r.json === null ? r.response : r.json, 'response');
    if (m) out.push(m);
  }
  for (const t of Object.keys(e.rows ?? {})) checkList(b.rows(t), e.rows[t], `rows.${t}`, out);
  for (const k of Object.keys(e.calls ?? {})) checkList(r.calls.filter((c) => c.kind === k), e.calls[k], `calls.${k}`, out);
  for (const t of Object.keys(e.changes ?? {})) {
    const want = e.changes[t];
    unknownKeys(want, ['inserted', 'updated', 'deleted'], `changes.${t}`);
    const got = r.changes[t] ?? { inserted: [], updated: [], deleted: [] };
    for (const k of ['inserted', 'updated', 'deleted'] as const) {
      if (want[k] !== undefined) checkList(got[k], want[k], `changes.${t}.${k}`, out);
    }
  }
  if (e.logs !== undefined) {
    const needles: Json[] = Array.isArray(e.logs) ? e.logs : [e.logs];
    for (const n of needles) if (!r.logs.some((l) => l.includes(String(n)))) out.push(`logs: nothing contains ${JSON.stringify(n)}`);
  }
}

/** Adds a file's or a case's `stubs`. */
export function applyStubs(b: Backend, stubs: Json, where: string): void {
  unknownKeys(stubs, Object.keys(STUB_KINDS), where);
  const add = (s: Stub): void => {
    try {
      b.stub(s);
    } catch (e) {
      throw new Error(`${where}: ${(e as Error).message}`);
    }
  };
  for (const key of Object.keys(stubs ?? {})) {
    const kind = STUB_KINDS[key]!;
    const v = stubs[key];
    if (Array.isArray(v)) {
      for (const s of [...v].reverse()) add({ kind, ...(s.when !== undefined ? { when: s.when } : {}), ...(s.times !== undefined ? { times: s.times } : {}), reply: s.reply ?? s } as Stub);
    } else if (key === 'tools' || key === 'agents' || key === 'sdk' || key === 'helpers') {
      // Keyed by name: tools: { SendReceipt: { sent: true } }
      const field = key === 'tools' ? 'tool' : key === 'agents' ? 'agent' : 'path';
      for (const name of Object.keys(v)) add({ kind, when: { [field]: name }, reply: v[name] });
    } else {
      add({ kind, reply: v });
    }
  }
}

function seedAll(b: Backend, seed: Json): void {
  for (const t of Object.keys(seed ?? {})) b.seed(t, seed[t]);
}

function modelsOf(v: Json, where: string): ModelMode | undefined {
  if (v === undefined || v === null) return undefined;
  if (v !== 'stub' && v !== 'autessa') throw new Error(`${where}: models must be "stub" or "autessa", not ${JSON.stringify(v)}.`);
  return v;
}

/** `run` names a tool, or an agent (then `inputs.message` is what the user says). */
function runOne(b: Backend, s: Json, as: Json, models: ModelMode | undefined): RunResult {
  const name = String(s.run);
  const isTool = b.toolsByLogicalId.has(name) || [...b.toolsByLogicalId.values()].some((t) => t.name === name);
  if (isTool || !b.agents.has(name)) return b.run(name, s.inputs ?? {}, as === undefined ? {} : { as });
  const message = typeof s.inputs === 'string' ? s.inputs : s.inputs?.message;
  if (typeof message !== 'string') throw new Error(`Running agent ${name} needs inputs.message: what the user says.`);
  return b.runAgent(name, message, { models: models ?? 'stub', ...(as === undefined ? {} : { as }) });
}

function step(b: Backend, s: Json, fallbackAs: Json, out: string[], models?: ModelMode): void {
  if (s.clock !== undefined) b.setClock(s.clock);
  if (s.advance !== undefined) b.advance(s.advance);
  if (s.seed) seedAll(b, s.seed);
  if (s.run === undefined) throw new Error('A case or step needs "run": the tool or agent to run.');
  const as = s.as !== undefined ? s.as : fallbackAs;
  const r = runOne(b, s, as, models);
  checkExpect(b, r, s.expect, out);
  if (out.length && r.unstubbed.length) out.push(`no stub answered: ${r.unstubbed.join('; ')}`);
  if (out.length) {
    const tail = r.logs.slice(-3);
    if (tail.length) out.push(`last logs:\n      ${tail.join('\n      ')}`);
  }
}

/** Runs one parsed test file. A broken file is reported as a failed case, so the rest still run. */
export function runCaseFile(b: Backend, doc: Json, file: string, only?: string): FileResult {
  const result: FileResult = { file, name: String(doc?.name ?? file), cases: [] };
  try {
    unknownKeys(doc, FILE_KEYS, file);
    if (!Array.isArray(doc.cases)) throw new Error(`${file}: needs a "cases" list.`);
  } catch (e) {
    result.cases.push({ name: '(file)', ok: false, failures: [(e as Error).message] });
    return result;
  }
  for (const c of doc.cases as Json[]) {
    const name = String(c.name ?? `case ${result.cases.length + 1}`);
    if (c.skip || (only && !name.includes(only))) continue;
    const failures: string[] = [];
    try {
      unknownKeys(c, CASE_KEYS, `case "${name}"`);
      b.reset();
      if (doc.clock !== undefined) b.setClock(doc.clock);
      if (c.clock !== undefined) b.setClock(c.clock);
      seedAll(b, doc.seed);
      seedAll(b, c.seed);
      // The fake bank's connections and their sharing: a case's own `bank` replaces the file's.
      if (c.bank !== undefined) b.setBank(c.bank);
      else if (doc.bank !== undefined) b.setBank(doc.bank);
      applyStubs(b, doc.stubs, `${file} stubs`);
      applyStubs(b, c.stubs, `case "${name}" stubs`);
      b.snapshot();
      const as = c.as !== undefined ? c.as : doc.as;
      // Agents run on stubs unless the file or case asks for Autessa's models.
      const models = modelsOf(c.models, `case "${name}"`) ?? modelsOf(doc.models, file);
      if (c.steps) {
        for (const s of c.steps as Json[]) {
          unknownKeys(s, STEP_KEYS, `case "${name}" step`);
          step(b, s, as, failures, models);
          if (failures.length) break;
        }
      } else {
        step(b, { run: c.run, inputs: c.inputs, advance: c.advance, expect: c.expect }, as, failures, models);
      }
    } catch (e) {
      failures.push((e as Error).message);
    }
    result.cases.push({ name, ok: failures.length === 0, failures });
  }
  return result;
}

/** The report every SDK prints. */
export function formatReport(results: FileResult[]): string {
  const lines: string[] = [];
  let passed = 0;
  let failed = 0;
  for (const f of results) {
    lines.push(f.name);
    for (const c of f.cases) {
      if (c.ok) passed++;
      else failed++;
      lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}`);
      for (const m of c.failures) lines.push(`       ${m}`);
    }
  }
  lines.push('', `${passed} passed, ${failed} failed`);
  return lines.join('\n');
}

export function allPassed(results: FileResult[]): boolean {
  return results.every((f) => f.cases.every((c) => c.ok));
}
