/** Runs the fake Autessa under Node: scripts in a separate vm context, with no access to Node. */
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { loadProject, loadStages, resolveTargets, type LoadedProject, type ProjectContext } from '../config';
import { projectToManifest, writeBuildOutput, yamlToManifest } from '../build';
import { Backend, type AgentRunResult, type AgentStartOptions, type AsSpec, type BackendInput, type Call, type HostApi, type RunOptions, type RunResult, type Stub, type StubKind, type TableChanges, type FakeBankFixture } from './core';

type Json = any;

function encodeBytes(bytes: Buffer, encoding: string): string {
  const e = encoding.toUpperCase();
  if (e === 'BASE64') return bytes.toString('base64');
  if (e === 'BASE64URL') return bytes.toString('base64url');
  return bytes.toString('hex');
}

const compiled = new Map<string, vm.Script>();

function scriptOf(source: string, filename: string): vm.Script {
  const key = `${filename}\0${source}`;
  let s = compiled.get(key);
  if (!s) {
    s = new vm.Script(source, { filename });
    compiled.set(key, s);
  }
  return s;
}

export const nodeHost: HostApi = {
  runScript(prelude, source, filename, configJson, timeoutMs, bridge) {
    const context = vm.createContext({}, { codeGeneration: { strings: true, wasm: false }, microtaskMode: 'afterEvaluate' });
    let script: vm.Script;
    try {
      script = scriptOf(source, filename);
    } catch (e) {
      return JSON.stringify({ ok: false, name: 'SyntaxError', message: (e as Error).message, syntax: true });
    }
    try {
      const install = scriptOf(prelude, 'prelude.js').runInContext(context) as (b: unknown, c: string) => void;
      install(bridge, configJson);
      script.runInContext(context, { timeout: Math.max(1, timeoutMs) });
      return '{"ok":true}';
    } catch (e) {
      const err = e as { code?: string; name?: unknown; message?: unknown };
      if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return JSON.stringify({ ok: false, timedOut: true });
      if (err && typeof err === 'object' && 'message' in err) return JSON.stringify({ ok: false, name: String(err.name ?? 'Error'), message: String(err.message) });
      return JSON.stringify({ ok: false, name: String(e), message: '' });
    }
  },
  parseScript(source) {
    try {
      new vm.Script(source);
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  },
  hmac(algorithm, key, message, encoding) {
    return encodeBytes(createHmac(algorithm.toLowerCase().replace('-', ''), key).update(message).digest(), encoding);
  },
  sha256(message, encoding) {
    return encodeBytes(createHash('sha256').update(message).digest(), encoding);
  },
  encode(text, encoding) {
    return encodeBytes(Buffer.from(text, 'utf8'), encoding);
  },
  timingSafeEqual(a, b) {
    // Compare fixed-length digests in constant time, so neither the content nor where it differs shows in the
    // timing; the length check comes after, on values whose comparison has already been made.
    const x = Buffer.from(a, 'utf8');
    const y = Buffer.from(b, 'utf8');
    const same = timingSafeEqual(createHash('sha256').update(x).digest(), createHash('sha256').update(y).digest());
    return same && x.length === y.length;
  },
  randomToken(length, alphabet) {
    const chars = Array.from(alphabet);
    let out = '';
    for (let i = 0; i < length; i++) out += chars[randomInt(chars.length)];
    return out;
  },
  randomBytes(n, encoding) {
    return encodeBytes(randomBytes(n), encoding);
  },
  randomUUID() {
    return randomUUID();
  },
};

/** Reads `.env.test`: `name=value` lines. Keys may be a secret's exact name, dashes included. */
export function readEnvTest(projectDir: string): Record<string, string> | null {
  const file = join(projectDir, '.env.test');
  if (!existsSync(file)) return null;
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([^#=\s][^=\s]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export interface HarnessOptions {
  /** The project folder. Default the current folder. */
  projectDir?: string;
  /** Use this stage's variables from autessa.stages.yaml. */
  stage?: string;
  /** Build for this target directly, instead of looking up `stage`. */
  context?: ProjectContext;
  /** Variable values, on top of the stage's. */
  variables?: Record<string, string | number | boolean>;
  /** Secret values by name, on top of `.env.test`. */
  secrets?: Record<string, string>;
  timeLimitSeconds?: number;
  /** Stubs that are missing answer with a placeholder (used by `autessa-cdk dev`). */
  lenientStubs?: boolean;
}

/** Built project the fake runs. */
export interface LoadedHarnessProject {
  input: BackendInput;
  loaded: LoadedProject;
  warnings: string[];
}

export async function loadForHarness(opts: HarnessOptions): Promise<LoadedHarnessProject> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const target = opts.stage ? resolveTargets(loadStages(projectDir), { stage: opts.stage })[0]! : undefined;
  const context = opts.context ?? (target ? { stage: target.stage, tenant: target.tenant, variables: target.variables } : {});
  const loaded = await loadProject(projectDir, context);
  const made = loaded.kind === 'code' ? projectToManifest(loaded.project, projectDir, { skipBuild: true }) : yamlToManifest(loaded.doc, projectDir, { skipBuild: true });
  writeBuildOutput(projectDir, made.manifest, made.files);
  const sources: Record<string, string> = {};
  for (const f of made.files) if (f.path.endsWith('.as')) sources[f.hash] = readFileSync(f.absPath, 'utf8');
  const secrets = { ...(readEnvTest(projectDir) ?? {}), ...(opts.secrets ?? {}) };
  const stageNames = loadStages(projectDir).stages.map((st) => st.name);
  const input: BackendInput = {
    manifest: made.manifest,
    sources,
    secrets,
    variables: { ...(context.variables ?? {}), ...(opts.variables ?? {}) },
    ...(opts.timeLimitSeconds !== undefined ? { timeLimitSeconds: opts.timeLimitSeconds } : {}),
    ...(opts.lenientStubs ? { lenientStubs: true } : {}),
    ...(stageNames.length ? { stages: stageNames } : {}),
  };
  return { input, loaded, warnings: made.warnings };
}

export class TableHandle {
  constructor(private readonly backend: Backend, private readonly name: string) {}

  /** Adds rows directly, with no access checks. Returns them with their ids. */
  seed(...rows: Array<Record<string, unknown>>): Json[] {
    return this.backend.seed(this.name, rows);
  }

  rows(where: Record<string, unknown> = {}): Json[] {
    return this.backend.rows(this.name, where);
  }

  one(where: Record<string, unknown> = {}): Json | undefined {
    return this.rows(where)[0];
  }

  count(where: Record<string, unknown> = {}): number {
    return this.rows(where).length;
  }
}

export type StubReply = Json | ((request: Json) => Json);

export class Harness {
  constructor(readonly backend: Backend) {}

  table(name: string): TableHandle {
    this.backend.table(name);
    return new TableHandle(this.backend, name);
  }

  /** Runs one tool. `as` is a project role, or `{role, user}`, `{anonymous: true}` or `{system: true}`. Default: the table owner. */
  run(tool: string, inputs: Record<string, unknown> = {}, opts: RunOptions = {}): RunResult {
    return this.backend.run(tool, inputs, opts);
  }

  /**
   * Sends one message to an agent and runs its turn: model turns from `agent` stubs (default) or, with
   * `{ models: 'autessa' }`, from Autessa's models; tool calls run here.
   */
  runAgent(agent: string, message: string, opts: AgentStartOptions = {}): AgentRunResult {
    return this.backend.runAgent(agent, message, opts);
  }

  /** Answer calls of `kind`, optionally only those matching `when`. The newest stub wins. */
  stub(kind: StubKind, reply: StubReply, when?: Json, times?: number): this {
    const s: Stub = { kind, ...(when !== undefined ? { when } : {}), ...(times !== undefined ? { times } : {}), ...(typeof reply === 'function' ? { fn: reply as (r: Json) => Json } : { reply }) };
    this.backend.stub(s);
    return this;
  }

  llm(reply: StubReply, when?: Json): this {
    return this.stub('llm', reply, when);
  }

  agent(reply: StubReply, when?: Json): this {
    return this.stub('agent', reply, when);
  }

  http(when: Json, reply: StubReply): this {
    return this.stub('http', reply, when);
  }

  tool(name: string, reply: StubReply): this {
    return this.stub('tool', reply, { tool: name });
  }

  sdk(path: string, reply: StubReply): this {
    return this.stub('sdk', reply, { path });
  }

  /**
   * The fake Bank accounts and Payments connectors: the company's connected banks, their accounts and
   * transactions, and who each connection is shared with (its owner, people, teams, apps or the company), as for
   * any connector. `bank.*`, `payments.*` and `connector.listConnectors()` in tools (and an app's bank and payments
   * calls in `autessa-cdk dev`) answer from it under the platform's connector rule.
   * Replaces what was there, transfers included; `reset()` empties it.
   */
  bank(fixture: FakeBankFixture | null): this {
    this.backend.setBank(fixture as Json);
    return this;
  }

  /** Every recorded call, or just those of one kind: llm, agent, http, sms, email, tool, sdk, helper. */
  calls(kind?: string): Call[] {
    return this.backend.calls(kind);
  }

  readonly clock = {
    set: (iso: string): void => this.backend.setClock(iso),
    advance: (by: string): void => this.backend.advance(by),
    now: (): string => this.backend.isoNow(),
  };

  /** Marks now as the point `changes()` compares against. */
  snapshot(): void {
    this.backend.snapshot();
  }

  /** What changed in each table since the last `snapshot()` (or since the start). */
  changes(): Record<string, TableChanges> {
    return this.backend.changes();
  }

  /** Empty tables, no stubs or calls, the default clock. */
  reset(): void {
    this.backend.reset();
  }
}

export type { AsSpec, RunOptions, RunResult };

/** Builds the project and returns a harness for it. No account or network needed. */
export async function createHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const { input } = await loadForHarness(opts);
  return new Harness(new Backend(input, nodeHost));
}
