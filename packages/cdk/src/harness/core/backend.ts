/**
 * The fake Autessa a project's tools run against. No Node APIs here: everything a host must supply
 * comes through `HostApi`, so the same code runs in each CDK's locked-down local sandbox (TypeScript, Python and Java).
 */
import { DbError, Store, cellValue, normalizePredicate, resolveAccess, shareKeysOf, tableDefOf, type Access, type RowShare, type ColumnRule, type Identity, type Json, type Predicate, type Row, type TableDef, type TablePolicy } from './db';
import { PRELUDE, wrapScript } from './prelude';
import { isSdkMethod, sdkStubProblem, unknownSdkMessage } from './sdk-names';
import { AgentRunner, type AgentStartOptions, type AgentStep, type ModelMode, type ModelTurnAnswer, type ModelTurnRequest } from './agent';
import { FakeBank, type BankCaller } from './bank';

export const HARNESS_VERSION = '1';
export const DEFAULT_TIME_LIMIT_SECONDS = 60;
export const DEFAULT_CLOCK = '2026-01-15T12:00:00.000Z';
const COMPANY_ID = '1000';

/** What a host supplies. Everything crossing this line is a string or a number. */
export interface HostApi {
  /** Runs `source` in a fresh sandbox after `prelude`. Returns JSON: `{ok:true}` or `{ok:false,name,message,timedOut?,syntax?}`. */
  runScript(prelude: string, source: string, filename: string, configJson: string, timeoutMs: number, bridge: (op: string, argsJson: string) => string): string;
  /** Parses without running. Returns '' when it parses, else the error text. */
  parseScript(source: string): string;
  hmac(algorithm: string, key: string, message: string, encoding: string): string;
  sha256(message: string, encoding: string): string;
  /** Text in BASE64 or BASE64URL. */
  encode(text: string, encoding: string): string;
  /**
   * Constant-time comparison of two UTF-8 strings (cryptoUtils.timingSafeEqual): the time taken doesn't depend on
   * where they differ.
   */
  timingSafeEqual(a: string, b: string): boolean;
  /** `length` characters drawn uniformly from `alphabet` (code points) by a cryptographically secure source. Inputs are already checked. */
  randomToken(length: number, alphabet: string): string;
  /** `n` cryptographically secure random bytes as `hex`, `base64` (padded) or `base64url` (unpadded). Inputs are already checked. */
  randomBytes(n: number, encoding: string): string;
  /** An RFC 4122 version 4 UUID, lowercase, from a cryptographically secure source. */
  randomUUID(): string;
  /** Answers a stub whose reply is a function in the host language. */
  callback?(id: string, requestJson: string): string;
  /**
   * Sends one model turn (a ModelTurnRequest as JSON) to Autessa's `POST /clients/agents/model-turn`
   * and returns `{status, body}` as JSON (status 0 when there was no response). Optional: without it,
   * agents run on stubs, or a host drives `agentStart` / `agentStep` itself.
   */
  modelTurn?(requestJson: string): string;
}

export interface BackendInput {
  manifest: Json;
  /** Source text by `sha256:` hash. */
  sources: Record<string, string>;
  /** Secret values by name, from `.env.test`. */
  secrets?: Record<string, string>;
  /** Stage variable values. */
  variables?: Record<string, unknown>;
  timeLimitSeconds?: number;
  /** `autessa-cdk dev`: stubs that are missing answer with a placeholder instead of an error. */
  lenientStubs?: boolean;
  /** Where agents' model turns come from in apps and `agents.invoke`: `stub` (default) or `autessa`. */
  models?: ModelMode;
  /** The project's stage names, from autessa.stages.yaml: messages suggest the first. */
  stages?: string[];
}

/** An agent run in a test: a tool run's result, plus what the agent did. */
export interface AgentRunResult extends RunResult {
  reply: string | null;
  blocked: boolean;
  stopReason: string | null;
  toolCalls: AgentStep['toolCalls'];
  conversationId: string;
}

export type StubKind = 'llm' | 'agent' | 'http' | 'sms' | 'email' | 'tool' | 'sdk' | 'helper';

export interface Stub {
  kind: StubKind;
  when?: Json;
  reply?: Json;
  /** Used up after this many matches. */
  times?: number;
  /** The reply comes from this host callback. */
  callback?: string;
  fn?: (request: Json) => Json;
}

export interface Call {
  kind: string;
  /** The tool that made the call. */
  by: string | null;
  [k: string]: unknown;
}

export interface AsSpec {
  role?: string;
  roles?: string[];
  /**
   * The person. `department` and `title` are what their organization's directory reported at sign-in: a project
   * team whose directory rule matches them puts them on it (`members` side) or makes them a lead of it (`leads` side,
   * and a lead is on the team too), as on the platform.
   */
  user?: { id?: string; email?: string; department?: string; title?: string };
  /**
   * Teams the person is on: names, or a project team's logicalId. They hold every project role assigned to one of
   * them (`{ team }` or `{ group }` assignments), as on the platform.
   */
  teams?: string[];
  companyRoles?: string[];
  anonymous?: boolean;
  system?: boolean;
  /** A signed-in app visitor: the platform sets `appUserEmail` for the script. */
  appUserEmail?: string;
  /** The visitor's row in the app's users table, for `$CURRENT_CUSTOMAPP_USER_ID`. */
  appUserId?: number | string;
}

export interface RunOptions {
  as?: string | AsSpec | null;
  /** Extra platform variables, for example AUTESSA_AGENT_NAME. */
  environment?: Record<string, string>;
}

export interface TableChanges {
  inserted: Json[];
  updated: Array<{ id: number; before: Json; after: Json }>;
  deleted: Json[];
}

export interface RunResult {
  ok: boolean;
  /** What the script passed to `response.setResponse`, as text, or null. */
  response: string | null;
  /** `response` parsed as JSON, or null when it isn't JSON. */
  json: Json;
  error: string | null;
  errorCategory: string | null;
  logs: string[];
  calls: Call[];
  changes: Record<string, TableChanges>;
  /** Calls no stub answered. */
  unstubbed: string[];
}

interface ToolDef {
  logicalId: string;
  name: string;
  id: string;
  toolType: string;
  script?: string;
  config: Json;
  description: string;
  inputSchema: Json;
}

/** An agent in the project, as the local runner runs it. */
export interface AgentDef {
  logicalId: string;
  id: string;
  name: string;
  /** The deployed agent's settings (`agentInstructions`, `model`, `maxIterations`...). */
  settings: Json;
  toolRefs: string[];
}

interface Frame {
  tool: ToolDef;
  vars: Record<string, string>;
  raw: Record<string, Json>;
  identity: Identity;
  logs: string[];
  response: string | null;
  sleptMs: number;
  timedOut: boolean;
  handles: Map<string, { name: string; encoding: string; username: string | null }>;
  usedSecrets: Set<string>;
  lastInvocationId: string | null;
  depth: number;
}

class ScriptThrow extends Error {
  constructor(message: string, readonly errorName: string = 'Error') {
    super(message);
  }
}

/** cryptoUtils.randomToken's default alphabet: base62. */
export const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A whole number from a script argument, or null. */
function wholeNumber(v: Json): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

/**
 * cryptoUtils.randomToken(length[, alphabet]) as the platform checks it: length 1..1024, alphabet 2..256 unique
 * characters (base62 when omitted). A bad input throws IllegalArgumentException with a plain message.
 */
export function randomTokenArgs(length: Json, alphabet: Json): { length: number; alphabet: string } {
  const n = wholeNumber(length);
  if (n === null || n < 1 || n > 1024) throw new ScriptThrow('randomToken length must be a whole number from 1 to 1024.', 'IllegalArgumentException');
  if (alphabet === null || alphabet === undefined) return { length: n, alphabet: BASE62 };
  if (typeof alphabet !== 'string') throw new ScriptThrow('randomToken alphabet must be a string of 2 to 256 unique characters.', 'IllegalArgumentException');
  const chars = Array.from(alphabet);
  if (chars.length < 2 || chars.length > 256 || new Set(chars).size !== chars.length) throw new ScriptThrow('randomToken alphabet must be a string of 2 to 256 unique characters.', 'IllegalArgumentException');
  return { length: n, alphabet };
}

/** cryptoUtils.randomBytes(n, encoding) as the platform checks it: n 1..4096; encoding hex, base64 or base64url. */
export function randomBytesArgs(n: Json, encoding: Json): { n: number; encoding: 'hex' | 'base64' | 'base64url' } {
  const count = wholeNumber(n);
  if (count === null || count < 1 || count > 4096) throw new ScriptThrow('randomBytes n must be a whole number from 1 to 4096.', 'IllegalArgumentException');
  const e = typeof encoding === 'string' ? encoding.trim().toLowerCase() : '';
  if (e !== 'hex' && e !== 'base64' && e !== 'base64url') throw new ScriptThrow('randomBytes encoding must be hex, base64 or base64url.', 'IllegalArgumentException');
  return { n: count, encoding: e };
}

const REF_TOKEN = /\{\{\s*ref:([A-Za-z][A-Za-z0-9_.-]*)\s*\}\}/g;
const SECRET_TOKEN = /\{\{\s*secret:([A-Za-z][A-Za-z0-9_.-]{0,99})\s*\}\}/g;
const VAR_TOKEN = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const ROW_PLACEHOLDER = /^(user|principal)\./;
const LONE_VAR = /^@@\{([^}:]+)\}$/;
const ANY_VAR = /@@\{([^}:]+)(?::([^}]*))?\}/g;
const MAX_DEPTH = 32;

/** A short stable id, so a script that hard-codes a logical name fails here as it would on the platform. */
function fakeId(prefix: string, logicalId: string): string {
  let h = 2166136261;
  for (let i = 0; i < logicalId.length; i++) {
    h ^= logicalId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${prefix}${(h >>> 0).toString(36)}`;
}

function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

function mapStrings(x: Json, f: (s: string) => string): Json {
  if (typeof x === 'string') return f(x);
  if (Array.isArray(x)) return x.map((v) => mapStrings(v, f));
  if (x && typeof x === 'object') {
    const out: Json = {};
    for (const k of Object.keys(x)) out[k] = mapStrings(x[k], f);
    return out;
  }
  return x;
}

function plainRow(r: Row): Json {
  return { id: r.id, ...clone(r.values) };
}

function parseJson(text: string | null): Json {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A tool's input schema: `inputSchema` when given, else built from the platform's `arguments`. */
function inputSchemaOf(def: Json): Json {
  if (def.inputSchema && typeof def.inputSchema === 'object') return def.inputSchema;
  const args: Json = def.arguments ?? {};
  const properties: Json = {};
  const required: string[] = [];
  for (const k of Object.keys(args)) {
    const a = args[k] ?? {};
    properties[k] = { ...(a.argumentSchema ?? { type: 'string' }), ...(a.description ? { description: String(a.description) } : {}) };
    if (a.isRequired) required.push(k);
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}

/** Glob with `*`, or an exact match. */
export function urlMatches(pattern: string, url: string): boolean {
  if (!pattern.includes('*')) return pattern === url || url.startsWith(pattern.endsWith('/') ? pattern : `${pattern}?`);
  const re = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${re}$`).test(url);
}

function hostOf(url: string): { scheme: string; host: string } | null {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/?#:]*)/.exec(url);
  return m ? { scheme: m[1]!.toLowerCase(), host: m[2]!.toLowerCase() } : null;
}

function isPrivateHost(host: string): boolean {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 0 || a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

export class Backend {
  readonly store: Store;
  readonly toolsByLogicalId = new Map<string, ToolDef>();
  readonly toolsById = new Map<string, ToolDef>();
  readonly agents = new Map<string, AgentDef>();
  readonly agentsById = new Map<string, AgentDef>();
  readonly tablesById = new Map<string, TableDef>();
  readonly roles = new Map<string, Json>();
  /** The project's teams by logicalId (`permissions.teams`). */
  readonly teams = new Map<string, Json>();
  readonly secretNames = new Set<string>();
  private readonly sealedByDeploy = new Set<string>();
  readonly apps: Json[];
  private readonly policies = new Map<string, Map<string, TablePolicy>>();
  private readonly refIds = new Map<string, string>();
  private readonly secretNameByLogicalId = new Map<string, string>();
  private readonly secrets: Record<string, string>;
  private readonly timeLimitMs: number;
  readonly lenient: boolean;
  readonly agentRunner: AgentRunner;
  /** The fake Bank accounts and Payments connectors (`bank.*`, `payments.*` and their app routes). */
  readonly bank: FakeBank;
  private stubs: Stub[] = [];
  private callLog: Call[] = [];
  private unstubbed: string[] = [];
  private clockMs: number;
  private baseline: ReturnType<Store['dump']>;
  private seq = 0;
  /** The identity `run` uses when a call names none. */
  defaultAs: string | AsSpec | null = null;
  /** Who table triggers run as: the deploying user on the platform. Default the table owner. */
  triggerAs: string | AsSpec | null = null;
  private readonly triggers = new Map<string, Json[]>();
  private events: Array<{ table: TableDef; event: string; row: Json; before: Json }> = [];
  /** Text that couldn't be resolved at load: bad `{{ref:...}}` and the like. */
  readonly problems: string[] = [];

  constructor(readonly input: BackendInput, private readonly host: HostApi) {
    this.clockMs = Date.parse(DEFAULT_CLOCK);
    this.secrets = input.secrets ?? {};
    this.timeLimitMs = (input.timeLimitSeconds ?? DEFAULT_TIME_LIMIT_SECONDS) * 1000;
    this.lenient = input.lenientStubs === true;
    this.agentRunner = new AgentRunner(this);
    this.bank = new FakeBank(() => this.isoNow(), (s) => host.sha256(s, 'HEX'));
    this.store = new Store(() => this.isoNow(), (s) => host.sha256(s, 'HEX'));
    const res: Json = input.manifest.resources ?? {};
    for (const t of res.tables ?? []) {
      const def = tableDefOf(t, fakeId('tb', String(t.logicalId)));
      this.store.add(def);
      this.tablesById.set(def.id, def);
      this.refIds.set(def.logicalId, def.id);
      this.triggers.set(def.logicalId, (t.schema?.dbTriggers ?? []).filter((x: Json) => x.enabled !== false && x.invokeToolActionConfig));
    }
    for (const s of res.secretRefs ?? []) {
      this.secretNames.add(String(s.name));
      this.secretNameByLogicalId.set(String(s.logicalId), String(s.name));
    }
    // A deploy makes and seals these, so nobody has the value. Locally a stand-in takes its place.
    for (const k of res.appKeys ?? []) {
      this.secretNames.add(String(k.secretName));
      this.sealedByDeploy.add(String(k.secretName));
      this.secretNameByLogicalId.set(String(k.logicalId), String(k.secretName));
    }
    for (const a of res.agents ?? []) {
      const toolRefs = (a.toolRefs ?? (a.agent?.tools ?? []).map((t: Json) => t?.toolId).filter((x: Json) => typeof x === 'string')) as string[];
      const agent: AgentDef = { logicalId: String(a.logicalId), id: fakeId('ag', String(a.logicalId)), name: String(a.agent?.name ?? a.name ?? a.logicalId), settings: a.agent ?? {}, toolRefs };
      this.agents.set(agent.logicalId, agent);
      this.agentsById.set(agent.id, agent);
      this.refIds.set(agent.logicalId, agent.id);
    }
    for (const k of ['managers', 'scheduledEvents', 'webhooks', 'mcpServers', 'externalConnectors', 'workQueues']) {
      for (const r of res[k] ?? []) this.refIds.set(String(r.logicalId), fakeId('rs', String(r.logicalId)));
    }
    for (const a of res.externalAgents ?? []) this.refIds.set(String(a.logicalId), fakeId('fw', String(a.logicalId)));
    this.apps = (input.manifest.apps ?? []) as Json[];
    for (const a of this.apps) this.refIds.set(String(a.logicalId), fakeId('ap', String(a.logicalId)));
    for (const t of res.tools ?? []) this.refIds.set(String(t.logicalId), fakeId('tl', String(t.logicalId)));
    for (const t of res.tools ?? []) this.addTool(t);
    this.loadRoles();
    this.baseline = this.store.dump();
  }

  /** The variable values a deploy would use: each declared default, then the stage's values. */
  variableValues(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const declared: Json = this.input.manifest.variables ?? {};
    for (const [name, v] of Object.entries(declared as Record<string, Json>)) {
      if (v && typeof v === 'object' && v.defaultValue !== undefined && v.defaultValue !== null) out[name] = v.defaultValue;
    }
    return { ...out, ...(this.input.variables ?? {}) };
  }

  /** The first stage in autessa.stages.yaml, or null. */
  firstStage(): string | null {
    return this.input.stages?.[0] ?? null;
  }

  /** Fills in `{{ref:...}}`, `{{secret:...}}` and `{{name}}`, as a deploy does. */
  resolveText(text: string, where: string): string {
    const vars = this.input.variables ?? {};
    const declared: Json = this.input.manifest.variables ?? {};
    return text
      .replace(REF_TOKEN, (m, name: string) => {
        const id = this.refIds.get(name);
        if (!id) this.problems.push(`${where} names {{ref:${name}}}, which is not in the project.`);
        return id ?? m;
      })
      .replace(SECRET_TOKEN, (m, name: string) => {
        const secret = this.secretNameByLogicalId.get(name);
        if (!secret) this.problems.push(`${where} names {{secret:${name}}}, which is not a SecretRef in the project.`);
        return secret ?? m;
      })
      .replace(VAR_TOKEN, (m, name: string) => {
        if (ROW_PLACEHOLDER.test(name)) return m;
        if (name in vars) return String(vars[name]);
        const d = declared[name]?.defaultValue;
        return d !== undefined && d !== null ? String(d) : m;
      });
  }

  private addTool(raw: Json): void {
    const logicalId = String(raw.logicalId);
    const def = raw.tool ?? {};
    const toolConfig = def.toolConfig ?? {};
    const where = `Tool "${logicalId}"`;
    const config = mapStrings(toolConfig.config ?? {}, (s) => this.resolveText(s, where));
    const hash = raw.source?.hash as string | undefined;
    let script: string | undefined;
    if (hash !== undefined) {
      const text = this.input.sources[hash];
      if (text === undefined) this.problems.push(`${where}: its source file is missing.`);
      else script = this.resolveText(text, where);
    } else if (typeof config.script === 'string') {
      script = config.script;
    }
    const tool: ToolDef = {
      logicalId,
      name: String(def.name ?? logicalId),
      id: this.refIds.get(logicalId)!,
      toolType: String(toolConfig.toolType ?? (script !== undefined ? 'AUTESSA_SCRIPT' : '')),
      config,
      description: String(def.description ?? ''),
      inputSchema: inputSchemaOf(def),
      ...(script !== undefined ? { script } : {}),
    };
    this.toolsByLogicalId.set(logicalId, tool);
    this.toolsById.set(tool.id, tool);
  }

  private loadRoles(): void {
    const p: Json = this.input.manifest.permissions ?? {};
    for (const t of p.teams ?? []) this.teams.set(String(t.logicalId), t);
    for (const r of p.roles ?? []) {
      this.roles.set(String(r.logicalId), r);
      this.policies.set(String(r.logicalId), new Map());
    }
    const rule = (c: Json): ColumnRule => ({
      columnName: String(c.columnName),
      // No visibility: plain columns read as they are, masked ones stay masked (as on the platform).
      ...(c.visibility ? { visibility: String(c.visibility).toUpperCase() as NonNullable<ColumnRule['visibility']> } : {}),
      ...(c.maskStrategy ? { maskStrategy: String(c.maskStrategy) } : {}),
      writable: c.writable !== false,
    });
    const put = (role: string, spec: Json): void => {
      const list = this.policies.get(role);
      if (!list) {
        this.problems.push(`rowLevelSecurity names role "${role}", which is not in permissions.roles.`);
        return;
      }
      const where = `Role "${role}" on table "${spec.table}"`;
      list.set(String(spec.table), {
        table: String(spec.table),
        rowPredicate: normalizePredicate(spec.rowPredicate, where),
        columnRules: (spec.columnRules ?? []).map(rule),
        writeCheck: String(spec.writeCheck ?? 'NONE').toUpperCase() as TablePolicy['writeCheck'],
        writePredicate: normalizePredicate(spec.writePredicate, where),
      });
    };
    for (const r of p.roles ?? []) for (const tp of r.tablePolicies ?? []) put(String(r.logicalId), tp);
    for (const rls of p.rowLevelSecurity ?? []) put(String(rls.role), rls);
    const squash = (s: string): string => s.replace(/[-_]/g, '').toUpperCase();
    // `<table>_READ` and `<table>_WRITE`: every row. A policy written out for the same table wins.
    for (const r of p.roles ?? []) {
      const role = String(r.logicalId);
      const writable = new Map<string, boolean>();
      for (const raw of r.permissions ?? []) {
        const perm = String(raw).trim().toUpperCase();
        const write = perm.endsWith('_WRITE');
        const name = perm.slice(0, perm.length - (write ? 6 : 5));
        for (const t of this.store.tables.values()) {
          if (name === 'TABLE' || squash(t.logicalId) === squash(name)) writable.set(t.logicalId, write || writable.get(t.logicalId) === true);
        }
      }
      const list = this.policies.get(role)!;
      for (const [table, write] of writable) {
        if (list.has(table)) continue;
        const t = this.store.tables.get(table)!;
        list.set(table, {
          table,
          rowPredicate: null,
          columnRules: write ? [] : t.columns.map((c) => ({ columnName: c.name, writable: false })),
          writeCheck: 'NONE',
          writePredicate: null,
        });
      }
    }
  }

  // ---------------------------------------------------------------- Test setup

  table(name: string): TableDef {
    const t = this.store.tables.get(name) ?? [...this.store.tables.values()].find((x) => x.name === name);
    if (!t) throw new Error(`No table "${name}" in this project. Tables: ${[...this.store.tables.keys()].join(', ') || 'none'}.`);
    return t;
  }

  seed(table: string, rows: Json[]): Json[] {
    const t = this.table(table);
    return rows.map((r) => plainRow(this.store.seed(t, r)));
  }

  rows(table: string, where: Json = {}): Json[] {
    const t = this.table(table);
    const keys = Object.keys(where ?? {});
    return this.store.rows(t).filter((r) => keys.every((k) => String(k === 'id' ? r.id : r.values[k]) === String(where[k]))).map(plainRow);
  }

  stub(s: Stub): void {
    // A stub for a name the runtime doesn't have would let a test pass on a call that fails in Autessa.
    const problem = s.kind === 'sdk' ? sdkStubProblem(s.when?.path) : null;
    if (problem) throw new Error(problem);
    this.stubs.push(s);
  }

  clearStubs(): void {
    this.stubs = [];
  }

  calls(kind?: string): Call[] {
    return kind ? this.callLog.filter((c) => c.kind === kind) : [...this.callLog];
  }

  clearCalls(): void {
    this.callLog = [];
    this.unstubbed = [];
  }

  now(): number {
    return this.clockMs;
  }

  isoNow(): string {
    return new Date(this.clockMs).toISOString();
  }

  setClock(iso: string | number): void {
    const ms = typeof iso === 'number' ? iso : Date.parse(iso);
    if (Number.isNaN(ms)) throw new Error(`Not a time: ${iso}. Use an ISO 8601 time such as 2026-03-01T12:00:00Z.`);
    this.clockMs = ms;
  }

  advance(by: string | number): void {
    this.clockMs += typeof by === 'number' ? by : parseDuration(by);
  }

  /** Marks now as the point `changes()` compares against. */
  snapshot(): void {
    this.baseline = this.store.dump();
  }

  changes(): Record<string, TableChanges> {
    return this.diff(this.baseline.rows, this.store.dump().rows);
  }

  private diff(before: Record<string, Row[]>, after: Record<string, Row[]>): Record<string, TableChanges> {
    const out: Record<string, TableChanges> = {};
    for (const table of Object.keys(after)) {
      const was = new Map((before[table] ?? []).map((r) => [r.id, r]));
      const c: TableChanges = { inserted: [], updated: [], deleted: [] };
      for (const r of after[table]!) {
        const prior = was.get(r.id);
        was.delete(r.id);
        if (!prior) c.inserted.push(plainRow(r));
        else if (JSON.stringify(prior.values) !== JSON.stringify(r.values)) c.updated.push({ id: r.id, before: plainRow(prior), after: plainRow(r) });
      }
      for (const r of was.values()) c.deleted.push(plainRow(r));
      if (c.inserted.length || c.updated.length || c.deleted.length) out[table] = c;
    }
    return out;
  }

  /** Empty tables, no stubs or calls, the default clock. */
  reset(): void {
    this.store.restore({ rows: {}, nextId: 1 });
    this.baseline = this.store.dump();
    this.stubs = [];
    this.events = [];
    this.clearCalls();
    this.clockMs = Date.parse(DEFAULT_CLOCK);
    this.seq = 0;
    this.agentRunner.reset();
    this.bank.load(null);
  }

  /** Sets the fake bank connections and who they are shared with (a test file's `bank`). Null: no connections. */
  setBank(fixture: Json): void {
    this.bank.load(fixture);
  }

  // ---------------------------------------------------------------- Identity

  identityOf(as: string | AsSpec | null | undefined): Identity {
    const given = as === undefined ? this.defaultAs : as;
    const none: Identity = { kind: 'OWNER', roles: [], id: 'owner', email: 'owner@example.test', teams: [], companyRoles: [], appUserId: null, isAppUser: false };
    if (given === null || given === undefined) return none;
    const spec: AsSpec = typeof given === 'string' ? { role: given } : given;
    if (spec.anonymous) return { ...none, kind: 'ANONYMOUS', id: null, email: null };
    if (spec.system) return { ...none, kind: 'SYSTEM', id: null, email: null };
    const named = spec.roles ?? (spec.role ? [spec.role] : []);
    for (const r of named) {
      if (!this.roles.has(r)) throw new Error(`No role "${r}" in this project. Roles: ${[...this.roles.keys()].join(', ') || 'none'}.`);
    }
    // A team is given by name, or a project team by its logicalId; the script sees names, as on the platform.
    const byDirectory = this.directoryTeams(spec.user?.department, spec.user?.title);
    const teams = [...new Set([...(spec.teams ?? []).map((t) => String(this.teams.get(t)?.name ?? t)), ...byDirectory.members, ...byDirectory.leads])];
    // As on the server, everyone on a team holds the roles assigned to it.
    const roles = [...named, ...this.rolesOfTeams(teams).filter((r) => !named.includes(r))];
    const label = (roles[0] ?? 'member').toLowerCase();
    return {
      kind: 'USER',
      roles,
      id: spec.user?.id ?? `user-${label}`,
      email: spec.user?.email ?? `${label}@example.test`,
      teams,
      ...(byDirectory.leads.length ? { leadOf: byDirectory.leads } : {}),
      companyRoles: spec.companyRoles ?? [],
      appUserId: spec.appUserId ?? null,
      isAppUser: spec.appUserEmail !== undefined,
    };
  }

  /**
   * The project teams (by name) whose directory rule matches a person with this department and job title: a side
   * matches when the department is in its departments OR the title is in its titles, exact, ignoring case and
   * surrounding spaces.
   */
  directoryTeams(department: string | undefined, title: string | undefined): { members: string[]; leads: string[] } {
    const fold = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');
    const dept = fold(department);
    const job = fold(title);
    const has = (list: unknown, v: string): boolean => !!v && Array.isArray(list) && list.some((x) => fold(x) === v);
    const matches = (side: Json | undefined): boolean => !!side && (has(side.departments, dept) || has(side.titles, job));
    const out = { members: [] as string[], leads: [] as string[] };
    if (!dept && !job) return out;
    for (const t of this.teams.values()) {
      const name = String(t.name ?? t.logicalId);
      if (matches(t.directory?.members)) out.members.push(name);
      if (matches(t.directory?.leads)) out.leads.push(name);
    }
    return out;
  }

  /** The project roles with a `TEAM` assignment naming one of these teams. */
  rolesOfTeams(teams: string[]): string[] {
    if (!teams.length) return [];
    const names = new Set(teams.map((t) => t.trim().toLowerCase()));
    const out: string[] = [];
    for (const [id, r] of this.roles) {
      const assigned = (r.assignments ?? []).some((a: Json) => String(a?.type ?? '').toUpperCase() === 'TEAM' && names.has(String(a.name ?? '').trim().toLowerCase()));
      if (assigned) out.push(id);
    }
    return out;
  }

  accessFor(identity: Identity, table: TableDef): Access {
    const list: TablePolicy[] = [];
    for (const r of identity.roles) {
      const p = this.policies.get(r)?.get(table.logicalId);
      if (p) list.push(p);
    }
    return resolveAccess(identity, list);
  }

  // ---------------------------------------------------------------- Running

  tool(name: string): ToolDef {
    const t = this.toolsByLogicalId.get(name) ?? [...this.toolsByLogicalId.values()].find((x) => x.name === name);
    if (!t) throw new Error(`No tool "${name}" in this project. Tools: ${[...this.toolsByLogicalId.keys()].join(', ') || 'none'}.`);
    return t;
  }

  agent(name: string): AgentDef {
    const a = this.agents.get(name) ?? this.agentsById.get(name) ?? [...this.agents.values()].find((x) => x.name === name);
    if (!a) throw new Error(`No agent "${name}" in this project. Agents: ${[...this.agents.keys()].join(', ') || 'none'}.`);
    return a;
  }

  /** @internal Records a call made outside a tool (by an agent run). */
  recordCall(kind: string, detail: Json): void {
    this.record(null, kind, detail);
  }

  /** @internal The reply of the newest matching stub. */
  stubReply(kind: StubKind, request: Json): { found: boolean; reply: Json } {
    const s = this.findStub(kind, request);
    return s ? { found: true, reply: this.replyOf(s, request) } : { found: false, reply: null };
  }

  /** @internal */
  noteUnstubbed(what: string): void {
    this.missing(what);
  }

  /** @internal The host's synchronous model turn, if it has one. */
  hostModelTurn(): ((request: ModelTurnRequest) => ModelTurnAnswer) | undefined {
    const h = this.host;
    if (!h.modelTurn) return undefined;
    return (request) => JSON.parse(h.modelTurn!(JSON.stringify(request))) as ModelTurnAnswer;
  }

  /** Starts an agent turn. In `autessa` mode, POST the step's `modelTurn` and pass the answer to `agentStep`. */
  agentStart(agent: string, message: string, opts: AgentStartOptions = {}): AgentStep {
    return this.agentRunner.start(agent, message, opts);
  }

  agentStep(conversationId: string, answer: ModelTurnAnswer): AgentStep {
    return this.agentRunner.step(conversationId, answer);
  }

  /** Sends one message to an agent and runs the whole turn, like `run` does for a tool. */
  runAgent(name: string, message: string, opts: AgentStartOptions = {}, modelTurn?: (request: ModelTurnRequest) => ModelTurnAnswer): AgentRunResult {
    const before = this.store.dump();
    const firstCall = this.callLog.length;
    const firstUnstubbed = this.unstubbed.length;
    const s = this.agentRunner.chat(name, message, opts, modelTurn);
    const logs = [...s.logs];
    this.drainTriggers(logs);
    return {
      ok: s.error === null,
      response: s.reply,
      json: parseJson(s.reply),
      error: s.error,
      errorCategory: s.errorCategory,
      logs,
      calls: this.callLog.slice(firstCall),
      changes: this.diff(before.rows, this.store.dump().rows),
      unstubbed: this.unstubbed.slice(firstUnstubbed),
      reply: s.reply,
      blocked: s.blocked,
      stopReason: s.stopReason,
      toolCalls: s.toolCalls,
      conversationId: s.conversationId,
    };
  }

  /** Runs one tool the way an API caller would: inputs arrive as strings. */
  run(name: string, inputs: Json = {}, opts: RunOptions = {}): RunResult {
    const tool = this.tool(name);
    const identity = this.identityOf(opts.as);
    const before = this.store.dump();
    const firstCall = this.callLog.length;
    const firstUnstubbed = this.unstubbed.length;
    const logs: string[] = [];
    const outcome = this.execute(tool, this.platformVars(tool, identity, opts), inputs ?? {}, identity, logs, 0);
    this.drainTriggers(logs);
    const parsed = outcome.response === null ? null : parseJson(outcome.response);
    return {
      ok: outcome.error === null,
      response: outcome.response,
      json: parsed,
      error: outcome.error,
      errorCategory: outcome.errorCategory,
      logs,
      calls: this.callLog.slice(firstCall),
      changes: this.diff(before.rows, this.store.dump().rows),
      unstubbed: this.unstubbed.slice(firstUnstubbed),
    };
  }

  /** Row triggers run after the tool that wrote the row, in order. */
  private drainTriggers(logs: string[]): void {
    for (let guard = 0; this.events.length && guard < 1000; guard++) {
      const e = this.events.shift()!;
      for (const t of this.triggers.get(e.table.logicalId) ?? []) {
        if (!triggerMatches(t.condition, e.event, e.row, e.before)) continue;
        const request = t.invokeToolActionConfig.toolExecutionRequest ?? {};
        const tool = this.toolsByLogicalId.get(String(request.toolId));
        if (!tool) continue;
        const rowVars: Record<string, string> = {};
        for (const k of Object.keys(e.row)) if (e.row[k] !== null && e.row[k] !== undefined) rowVars[k] = String(e.row[k]);
        const inputs = this.fill(request.variables ?? {}, rowVars, {});
        const identity = this.identityOf(this.triggerAs);
        this.callLog.push({ kind: 'trigger', by: null, trigger: String(t.triggerName ?? ''), tool: tool.logicalId, inputs });
        const out = this.execute(tool, this.platformVars(tool, identity, { as: this.triggerAs }), inputs, identity, logs, 0);
        if (out.error) logs.push(`[TRIGGER] ${String(t.triggerName ?? tool.logicalId)} failed: ${out.error}`);
      }
    }
  }

  private platformVars(tool: ToolDef, identity: Identity, opts: RunOptions): Record<string, string> {
    const given = opts.as === undefined ? this.defaultAs : opts.as;
    const appUser = given && typeof given === 'object' ? given.appUserEmail : undefined;
    return {
      AUTESSA_COMPANY_ID: COMPANY_ID,
      AUTESSA_TOOL_NAME: tool.name,
      AUTESSA_RUN_ID: `run-${++this.seq}`,
      ...(identity.id ? { AUTESSA_ACTING_USER_ID: identity.id, AUTESSA_ACTING_USER_TYPE: 'PLATFORM_USER' } : {}),
      ...(appUser ? { appUserEmail: appUser } : {}),
      ...(opts.environment ?? {}),
    };
  }

  /** Runs a tool of any type. `inherited` are the caller's variables, which a nested tool also sees. */
  private execute(tool: ToolDef, inherited: Record<string, string>, inputs: Json, identity: Identity, logs: string[], depth: number): { response: string | null; result: Json; error: string | null; errorCategory: string | null } {
    const vars: Record<string, string> = { ...inherited };
    const raw: Record<string, Json> = {};
    for (const k of Object.keys(inputs)) {
      if (k === 'appUserEmail') continue;
      const v = inputs[k];
      raw[k] = v;
      if (v === undefined || (v === null && depth === 0)) continue;
      // A nested call's null substitutes an empty string.
      vars[k] = v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    }
    vars['AUTESSA_TOOL_NAME'] = tool.name;
    // The clock moves 1 ms per tool run: still repeatable, and values built from the time stay unique.
    this.clockMs += 1;
    const replaced = this.findStub('tool', { tool: tool.logicalId, inputs: clone(raw) });
    if (replaced) {
      const reply = this.replyOf(replaced, { tool: tool.logicalId, inputs: clone(raw) });
      return { response: typeof reply === 'string' ? reply : JSON.stringify(reply), result: reply, error: null, errorCategory: null };
    }
    if (tool.toolType === 'AUTESSA_SCRIPT' && tool.script !== undefined) return this.runScript(tool, vars, raw, identity, logs, depth);
    const result = this.native(tool, vars, raw, identity);
    return { response: typeof result === 'string' ? result : JSON.stringify(result), result, error: null, errorCategory: null };
  }

  private runScript(tool: ToolDef, vars: Record<string, string>, raw: Record<string, Json>, identity: Identity, logs: string[], depth: number): { response: string | null; result: Json; error: string | null; errorCategory: string | null } {
    const frame: Frame = {
      tool, vars, raw, identity, logs, response: null, sleptMs: 0, timedOut: false,
      handles: new Map(), usedSecrets: new Set(), lastInvocationId: null, depth,
    };
    const bridge = (op: string, json: string): string => {
      try {
        const value = this.dispatch(frame, op, JSON.parse(json));
        return JSON.stringify({ value: value === undefined ? null : value });
      } catch (e) {
        const err = e as Error;
        return JSON.stringify({ thrown: { name: e instanceof ScriptThrow ? e.errorName : 'Error', message: err?.message ?? String(e) } });
      }
    };
    const config = JSON.stringify({ variables: vars, seed: (this.clockMs % 2147483647) + this.seq });
    const out = JSON.parse(this.host.runScript(PRELUDE, wrapScript(tool.script!), `${tool.logicalId}.as`, config, this.timeLimitMs, bridge)) as Json;
    if (out.ok && !frame.timedOut) return { response: frame.response, result: frame.response, error: null, errorCategory: null };
    if (out.timedOut || frame.timedOut) {
      const seconds = Math.round(this.timeLimitMs / 1000);
      const error = `Script exceeded its wall-clock time limit of ${seconds} second${seconds === 1 ? '' : 's'} and was aborted.`;
      logs.push(`[SCRIPT_TIMEOUT] ${error}`);
      return { response: null, result: error, error, errorCategory: 'SCRIPT_TIMEOUT' };
    }
    const name = String(out.name ?? 'Error');
    const error = out.message ? `${name}: ${String(out.message)}` : name;
    const category = out.syntax || name === 'SyntaxError' ? 'JS_SYNTAX_ERROR' : name === 'ReferenceError' ? 'JS_REFERENCE_ERROR' : name === 'TypeError' ? 'JS_TYPE_ERROR' : 'UNKNOWN_ERROR';
    if (category !== 'UNKNOWN_ERROR') logs.push(`[${category}] ${error}`);
    return { response: null, result: error, error, errorCategory: category };
  }

  private timestamp(): string {
    return this.isoNow().replace('T', ' ').replace('Z', '');
  }

  private record(frame: Frame | null, kind: string, detail: Json): void {
    this.callLog.push({ kind, by: frame ? frame.tool.logicalId : null, ...detail });
  }

  private dispatch(f: Frame, op: string, a: Json): Json {
    switch (op) {
      case 'clock.now': return this.clockMs;
      case 'console': f.logs.push(`[${this.timestamp()}] [${a[0]}] ${a[1]}`); return null;
      case 'print': f.logs.push(`[OUTPUT] ${a}`); return null;
      case 'response': f.response = a; return null;
      case 'wait': return this.sleep(f, Number(a));
      case 'tools.invokeById': return this.invokeById(f, a[0], a[1]);
      case 'tools.invokeAll': return this.invokeAll(f, a);
      case 'tools.lastInvocationId': return f.lastInvocationId;
      case 'agents.invoke': return JSON.stringify(this.invokeAgent(f, a[0], a[1], a[2], a[3]));
      case 'agents.invokeAll': {
        const runs = (typeof a === 'string' ? JSON.parse(a) : a) as Json[];
        return JSON.stringify(runs.map((r) => this.invokeAgent(f, r.agentId, r.message ?? r.userMessage, null, null)));
      }
      case 'llm.invoke': return JSON.stringify(this.llm(f, String(a[0] ?? ''), String(a[1] ?? ''), a[2]));
      case 'api': return JSON.stringify(this.http(f, a[0], a[1], a[2]));
      case 'secrets.ref': return this.secretRef(f, a[0], a[1]);
      case 'secrets.verifyHmac': {
        const opts = a[3] ?? {};
        const signature = this.host.hmac(String(opts.algorithm ?? 'SHA256'), this.secretValue(f, a[0]), String(a[1]), String(opts.encoding ?? 'HEX'));
        return signature.toLowerCase() === String(a[2]).toLowerCase();
      }
      case 'secrets.hmac': {
        const opts = a[2] ?? {};
        return this.host.hmac(String(opts.algorithm ?? 'SHA256'), this.secretValue(f, a[0]), String(a[1]), String(opts.encoding ?? 'HEX'));
      }
      case 'secrets.signJwt': {
        const value = this.secretValue(f, a[0]);
        const body = `${this.host.encode(JSON.stringify({ ...(a[1] ?? {}), alg: 'HS256' }), 'BASE64URL')}.${this.host.encode(JSON.stringify(a[2] ?? {}), 'BASE64URL')}`;
        return `${body}.${this.host.hmac('SHA256', value, body, 'BASE64URL')}`;
      }
      case 'crypto.hmac': return this.host.hmac(String(a[2]), String(a[0]), String(a[1]), String(a[3]));
      case 'crypto.hash': return this.host.sha256(String(a[0]), String(a[1]));
      case 'crypto.timingSafeEqual': return a[0] === null || a[1] === null ? false : this.host.timingSafeEqual(String(a[0]), String(a[1]));
      case 'crypto.randomToken': {
        const t = randomTokenArgs(a[0], a[1]);
        return this.host.randomToken(t.length, t.alphabet);
      }
      case 'crypto.randomBytes': {
        const b = randomBytesArgs(a[0], a[1]);
        return this.host.randomBytes(b.n, b.encoding);
      }
      case 'crypto.randomUUID': return this.host.randomUUID();
      case 'helper': return this.helper(f, a[0], a[1], a[2]);
      case 'sdk':
        // The runtime's autessa tree has only these methods; anything else is undefined there.
        if (!isSdkMethod(String(a[0]))) throw new ScriptThrow(unknownSdkMessage(String(a[0])), 'TypeError');
        return this.sdk(f, a[0], a[1]);
      default: throw new Error(`Unknown local runner call ${op}.`);
    }
  }

  private sleep(f: Frame, ms: number): null {
    f.sleptMs += ms;
    this.clockMs += ms;
    if (f.sleptMs >= this.timeLimitMs) {
      f.timedOut = true;
      throw new ScriptThrow('sleep interrupted');
    }
    return null;
  }

  private toolEnvelope(code: string, message: string): string {
    return JSON.stringify({ error: true, errorCode: code, errorMessage: message });
  }

  private invokeById(f: Frame, idArg: Json, json: string | null): string {
    const shown = String(idArg);
    if (idArg === null || idArg === '') return this.toolEnvelope('BAD_TOOL_ID', `Could not resolve tool id '${shown}': toolId is empty`);
    if (typeof idArg === 'number' || /^\d+$/.test(shown)) return this.toolEnvelope('BAD_TOOL_ID', `Could not resolve tool id '${shown}': numeric ids are refused. Use {{ref:<logicalId>}}.`);
    const tool = this.toolsById.get(shown);
    if (!tool) {
      if (this.toolsByLogicalId.has(shown)) return this.toolEnvelope('BAD_TOOL_ID', `Could not resolve tool id '${shown}': that is a logical name, and the tenant gives each tool its own id. Use {{ref:${shown}}}.`);
      return this.toolEnvelope('TOOL_NOT_FOUND', `No tool with id ${shown}`);
    }
    if (f.depth + 1 > MAX_DEPTH) return this.toolEnvelope('EXECUTION_ERROR', 'Tools call each other too deeply.');
    let inputs: Json = {};
    try {
      inputs = json === null || json === undefined || json === '' ? {} : JSON.parse(json);
    } catch (e) {
      return this.toolEnvelope('EXECUTION_ERROR', (e as Error).message);
    }
    const invocationId = `inv-${++this.seq}`;
    f.lastInvocationId = invocationId;
    this.record(f, 'tool', { tool: tool.logicalId, inputs: clone(inputs) });
    const out = this.execute(tool, f.vars, inputs, f.identity, f.logs, f.depth + 1);
    if (out.result === null || out.result === undefined) return this.toolEnvelope('NULL_RESULT', 'Executor returned no result');
    return this.unwrap(out.result, invocationId);
  }

  /** One `JSON.parse` always works on the result, however the tool produced it. */
  private unwrap(result: Json, invocationId: string): string {
    if (typeof result === 'string') {
      const t = result.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        const parsed = parseJson(result);
        if (parsed && !Array.isArray(parsed) && parsed.invocationId === undefined) return JSON.stringify({ ...parsed, invocationId });
        return result;
      }
      return JSON.stringify(result);
    }
    if (result && typeof result === 'object' && !Array.isArray(result) && result.invocationId === undefined) return JSON.stringify({ ...result, invocationId });
    return JSON.stringify(result);
  }

  private invokeAll(f: Frame, a: Json): string {
    const list = (typeof a === 'string' ? JSON.parse(a) : a) as Json[];
    return JSON.stringify(list.map((e) => {
      const vars = e.variablesJson ?? (e.variables !== undefined ? JSON.stringify(e.variables) : null);
      return JSON.parse(this.invokeById(f, e.toolId, typeof vars === 'string' ? vars : vars === null ? null : JSON.stringify(vars)));
    }));
  }

  // ---------------------------------------------------------------- Stubs

  private findStub(kind: StubKind, request: Json): Stub | null {
    for (let i = this.stubs.length - 1; i >= 0; i--) {
      const s = this.stubs[i]!;
      if (s.kind !== kind || (s.times !== undefined && s.times <= 0)) continue;
      if (stubMatches(kind, s.when, request)) {
        if (s.times !== undefined) s.times--;
        return s;
      }
    }
    return null;
  }

  private replyOf(s: Stub, request: Json): Json {
    if (s.fn) return s.fn(request);
    if (s.callback && this.host.callback) return JSON.parse(this.host.callback(s.callback, JSON.stringify(request)));
    return clone(s.reply);
  }

  private missing(what: string): void {
    this.unstubbed.push(what);
  }

  private llm(f: Frame | null, system: string, user: string, maxTokens: Json): Json {
    const request = { system, user, maxTokens: maxTokens ?? null };
    this.record(f, 'llm', request);
    const s = this.findStub('llm', request);
    if (!s) {
      if (this.lenient) return { success: true, id: 'local', content: '(local reply: no model runs here)' };
      this.missing(`llm: ${user.slice(0, 80)}`);
      return { success: false, errorCode: 'NOT_STUBBED', errorMessage: 'No LLM stub matched this call. Add one with stubs.llm in the test case or harness.llm(...).' };
    }
    const reply = this.replyOf(s, request);
    if (reply && reply.error) return { success: false, errorCode: String(reply.error.code ?? 'INVOCATION_ERROR'), errorMessage: String(reply.error.message ?? 'stubbed failure') };
    const content = typeof reply === 'string' ? reply : reply && reply.content !== undefined ? reply.content : JSON.stringify(reply);
    return { success: true, id: `local-${++this.seq}`, content: typeof content === 'string' ? content : JSON.stringify(content), ...(reply?.usage ? { usage: reply.usage } : {}) };
  }

  private invokeAgent(f: Frame | null, idArg: Json, message: Json, images: Json, promptVariables: Json): Json {
    const agent = this.agentsById.get(String(idArg));
    if (!agent) {
      const hint = this.agents.has(String(idArg)) ? ` Use {{ref:${String(idArg)}}}.` : '';
      return { success: false, error: `No agent with id ${String(idArg)}.${hint}`, errorKind: 'AGENT_NOT_FOUND' };
    }
    const request: Json = { agent: agent.logicalId, message: String(message ?? ''), ...(images ? { images } : {}), ...(promptVariables ? { promptVariables } : {}) };
    this.record(f, 'agent', request);
    const s = this.findStub('agent', request);
    if (!s) {
      if (this.lenient) return { success: true, content: `(local reply from ${agent.name}: no model runs here)`, conversationId: `conv-${++this.seq}` };
      this.missing(`agent ${agent.logicalId}: ${request.message.slice(0, 80)}`);
      return { success: false, error: `No agent stub matched ${agent.logicalId}. Add one with stubs.agents in the test case or harness.agent(...).`, errorKind: 'NOT_STUBBED' };
    }
    const reply = this.replyOf(s, request);
    if (reply && reply.error) return { success: false, error: String(reply.error.message ?? reply.error), errorKind: String(reply.error.code ?? 'AGENT_FAILED') };
    const content = typeof reply === 'string' ? reply : reply?.content ?? JSON.stringify(reply);
    return { success: true, content, conversationId: `conv-${++this.seq}` };
  }

  private secretValue(f: Frame, name: string): string {
    const n = String(name);
    if (!this.secretNames.has(n)) throw new ScriptThrow(`SECRET_USE_DENIED: "${n}" is not a SecretRef in this project.`);
    const value = this.secrets[n];
    if (value === undefined) {
      if (this.lenient || this.sealedByDeploy.has(n)) return 'local-placeholder-secret';
      throw new ScriptThrow(`SECRET_USE_DENIED: no value for "${n}". Add it to .env.test.`);
    }
    f.usedSecrets.add(n);
    return value;
  }

  private secretRef(f: Frame, name: string, opts: Json): string {
    this.secretValue(f, name);
    const handle = `[[autessa-secret:${f.handles.size + 1}-${++this.seq}]]`;
    f.handles.set(handle, { name: String(name), encoding: String(opts?.encoding ?? 'raw'), username: opts?.username ?? null });
    return handle;
  }

  private secretForm(h: { name: string; encoding: string; username: string | null }): string {
    const value = this.secrets[h.name] ?? 'local-placeholder-secret';
    if (h.encoding !== 'basic') return value;
    return this.host.encode(h.username !== null ? `${h.username}:${value}` : `${value}:`, 'BASE64');
  }

  private fillSecrets(f: Frame | null, text: string): { sent: string; shown: string } {
    let sent = text;
    let shown = text;
    if (f) {
      for (const [handle, h] of f.handles) {
        sent = sent.split(handle).join(this.secretForm(h));
        shown = shown.split(handle).join(`[secret:${h.name}]`);
      }
    }
    return { sent, shown };
  }

  private http(f: Frame | null, method: string, requestJson: Json, bodyArg: Json): Json {
    const fail = (code: string, message: string): Json => ({ error: true, errorCode: code, errorMessage: message, statusCode: -1, body: '', headers: {} });
    let req: Json;
    try {
      req = typeof requestJson === 'string' ? JSON.parse(requestJson) : requestJson;
    } catch (e) {
      return fail('UNKNOWN_ERROR', (e as Error).message);
    }
    const endpoint = String(req?.endpoint ?? '');
    const parsed = hostOf(endpoint);
    if (!parsed || (parsed.scheme !== 'http' && parsed.scheme !== 'https') || isPrivateHost(parsed.host)) {
      return fail('SSRF_BLOCKED', 'Requests to private addresses are not allowed');
    }
    const bodyValue = bodyArg ?? req.body;
    const body = bodyValue === undefined || bodyValue === null ? null : typeof bodyValue === 'string' ? bodyValue : JSON.stringify(bodyValue);
    const allText = `${endpoint}${JSON.stringify(req.headers ?? {})}${body ?? ''}`;
    const usesSecret = f !== null && [...f.handles.keys()].some((h) => allText.includes(h));
    if (usesSecret && (parsed.scheme !== 'https' || [...f!.handles.keys()].some((h) => hostOf(endpoint)?.host.includes(h.toLowerCase())))) {
      return fail('SECRET_HOST_NOT_ALLOWED', 'A secret can only be sent over https, and never in the hostname.');
    }
    const url = this.fillSecrets(f, endpoint);
    const headersOut: Json = {};
    const headersSent: Json = {};
    for (const k of Object.keys(req.headers ?? {})) {
      const v = this.fillSecrets(f, String(req.headers[k]));
      headersOut[k] = v.shown;
      headersSent[k] = v.sent;
    }
    const bodyText = body === null ? null : this.fillSecrets(f, body);
    const request: Json = { method, url: url.shown, headers: headersOut, body: bodyText?.shown ?? null };
    this.record(f, 'http', request);
    const matched = this.findStub('http', { ...request, sentUrl: url.sent });
    if (!matched) {
      if (this.lenient) return { statusCode: 200, body: '{}', headers: { 'content-type': 'application/json' } };
      this.missing(`http: ${method} ${url.shown}`);
      return fail('IO_ERROR', `No HTTP stub matched ${method} ${url.shown}. Local tests never reach the network; add one with stubs.http or harness.http(...).`);
    }
    const reply = this.replyOf(matched, { ...request, sentHeaders: headersSent, sentBody: bodyText?.sent ?? null });
    if (reply && reply.error) return fail(String(reply.error.code ?? 'IO_ERROR'), String(reply.error.message ?? 'stubbed failure'));
    const status = Number(reply?.status ?? reply?.statusCode ?? 200);
    const bodyOut = reply?.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    const headers = reply?.headers ?? {};
    return { statusCode: status, body: this.redact(f, bodyOut), headers: mapStrings(headers, (s) => this.redact(f, s)) };
  }

  /** A service that echoes a secret back can't leak it into the script. */
  private redact(f: Frame | null, text: string): string {
    if (!f) return text;
    let out = text;
    for (const n of f.usedSecrets) {
      const v = this.secrets[n];
      if (v === undefined || v.length < 4) continue;
      for (const form of [v, this.host.encode(v, 'BASE64'), this.host.encode(v, 'BASE64URL')]) out = out.split(form).join('[redacted secret]');
    }
    return out;
  }

  private helper(f: Frame, name: string, method: string, args: Json[]): Json {
    const path = `${name}.${method}`;
    if (path === 'db.upsertByExternalId') return this.upsert(f, args[0], args[1], args[2]);
    this.record(f, 'helper', { path, args: clone(args) });
    if (name === 'metrics' && (method === 'count' || method === 'gauge')) return this.metric(f, method, args);
    if (name === 'metrics') return null;
    const s = this.findStub('helper', { path, args });
    if (s) return this.replyOf(s, { path, args });
    if (name === 'bank' || name === 'payments') {
      if (!FakeBank.has(name, method)) throw new ScriptThrow(`${path} is not a function`, 'TypeError');
      return this.bank.script(name, method, args, this.bankCaller(f.identity));
    }
    if (path === 'connector.listConnectors') {
      // With a fake bank, scripts find its connections the platform's way.
      const listed = this.bank.listConnectors(this.bankCaller(f.identity));
      if (listed !== null) return listed;
    }
    if (name === 'connector') {
      this.missing(`helper: ${path}`);
      return JSON.stringify({ error: true, errorCode: 'NOT_STUBBED', errorMessage: `No stub for ${path}. Add one with stubs.helpers.` });
    }
    throw new ScriptThrow(`${path} isn't available in local testing. Stub it with stubs.helpers, or test it in a tenant.`);
  }

  /**
   * `metrics.count` and `metrics.gauge`, as on the platform: true for a metric the project declares, of the right kind;
   * otherwise false, never thrown, with the reason noted once per name in the run's log.
   */
  private metric(f: Frame, method: 'count' | 'gauge', args: Json[]): boolean {
    const name = String(args[0] ?? '');
    const declared = ((this.input.manifest.resources?.metrics ?? []) as Json[]).find((m) => String(m.name ?? m.logicalId) === name);
    const gauge = method === 'gauge';
    const given = gauge ? args[args.length === 2 ? 1 : 2] : args[2];
    const value = given === undefined || given === null ? (gauge ? NaN : 1) : Number(given);
    const kind = String(declared?.kind ?? 'COUNT');
    let why: string | null = null;
    if (!Number.isFinite(value) || value < 0 || value > 1e12) why = 'the number must be from 0 to 1000000000000.';
    else if (!declared) why = `"${name}" isn't one of this project's metrics. Declare it in the project's metrics and deploy.`;
    else if ((kind === 'GAUGE') !== gauge) why = `"${name}" is a ${kind} metric: use metrics.${kind === 'GAUGE' ? 'gauge' : 'count'}.`;
    if (why === null) return true;
    const note = `metrics: "${name}" was not kept: ${why}`;
    if (!f.logs.includes(note)) f.logs.push(note);
    return false;
  }

  private tableById(id: Json): TableDef | null {
    const key = String(id);
    return this.tablesById.get(key) ?? this.store.tables.get(key) ?? null;
  }

  private upsert(f: Frame, tableId: Json, key: string, rowsJson: Json): string {
    const t = this.tableById(tableId);
    if (!t) return JSON.stringify({ error: true, errorCode: 'TABLE_NOT_FOUND', errorMessage: `No table with id ${String(tableId)}.` });
    const access = this.accessFor(f.identity, t);
    const rows = (typeof rowsJson === 'string' ? JSON.parse(rowsJson) : rowsJson) as Json[];
    let inserted = 0;
    let updated = 0;
    try {
      for (const cells of rows) {
        const want = cellValue(cells[key]);
        const existing = this.store.scope(t, access).find((r) => String(r.values[key]) === String(want));
        if (existing) {
          this.store.update(t, existing.id, cells, access);
          updated++;
        } else {
          this.store.insert(t, cells, access);
          inserted++;
        }
      }
    } catch (e) {
      if (e instanceof DbError) return JSON.stringify({ error: true, errorCode: e.code, errorMessage: e.message });
      throw e;
    }
    return JSON.stringify({ inserted, updated });
  }

  private sdk(f: Frame, path: string, body: Json): Json {
    this.record(f, 'sdk', { path, body: clone(body) });
    const s = this.findStub('sdk', { path, body });
    if (s) {
      const reply = this.replyOf(s, { path, body });
      if (reply && reply.errors) return { ok: false, errors: reply.errors };
      return { ok: true, status: 200, data: reply };
    }
    if (path === 'user.role') {
      const i = f.identity;
      if (i.isAppUser || !i.email) return { ok: false, errorCode: 'SDK_IDENTITY_UNAVAILABLE', errors: ['This run has no signed-in member.'] };
      return { ok: true, status: 200, data: { user: { id: i.id, email: i.email }, roles: i.companyRoles } };
    }
    const data = this.sdkTable(f, path, body) ?? this.sdkShares(f, path, body);
    if (data !== undefined) return data;
    const bank = /^poweruser\.((?:connectors\.bank|payments\.transfers)\..+)$/.exec(path);
    if (bank) {
      const r = this.bank.appCall(bank[1]!.split('.').join('/'), body, this.bankCaller(f.identity));
      if (r) return r.status === 200 ? { ok: true, status: 200, data: r.body } : { ok: false, status: r.status, errors: r.body.errors, body: r.body };
    }
    if (this.lenient) return { ok: true, status: 200, data: {} };
    this.missing(`sdk: ${path}`);
    return { ok: false, errors: [`No stub for autessa.${path}. Add one with stubs.sdk.`] };
  }

  /**
   * `autessa.autessadb.shares.*` against the in-memory shares, with the platform's rules: table admins (here, the owner),
   * people whose role sees every row and editors of the rows may share; anyone may drop their own share; the last editor
   * stays.
   */
  private sdkShares(f: Frame, path: string, body: Json): Json | undefined {
    const m = /^autessadb\.shares\.(share|list|unshare)$/.exec(path);
    if (!m) return undefined;
    const t = this.tableById(body?.tableId);
    if (!t) return { ok: false, status: 404, errors: [`No table with id ${String(body?.tableId)}.`] };
    if (!t.rowShares) return { ok: false, status: 400, errors: ["Row sharing isn't turned on for this table."] };
    const i = f.identity;
    const access = this.accessFor(i, t);
    const keys = i.kind === 'USER' && !i.isAppUser && i.id ? shareKeysOf(i) : [];
    if (!access.exempt && !keys.length) return { ok: false, status: 403, errors: ['Only a person at the company can share rows.'] };
    const store = this.store;
    const live = (s: RowShare): boolean => (s.kind === 'GROUP' ? s.group === t.rowShares!.group : s.table === t.logicalId);
    let target: { kind: 'ROW' | 'GROUP'; rowId?: unknown; key?: string };
    if (m[1] === 'unshare') {
      const share = store.shares.find((x) => x.id === String(body?.shareId) && live(x));
      if (!share) return { ok: false, status: 404, errors: ["Not found, or you don't have access to it."] };
      target = share.kind === 'GROUP' ? { kind: 'GROUP', key: share.key } : { kind: 'ROW', rowId: share.rowId };
    } else if ((body?.rowId === undefined || body?.rowId === null) === !body?.groupKey) {
      return { ok: false, status: 400, errors: ['Name either one row (rowId) or one share group (groupKey).'] };
    } else {
      target = body.groupKey ? { kind: 'GROUP', key: String(body.groupKey) } : { kind: 'ROW', rowId: body.rowId };
    }
    const of = (x: { kind: string; rowId?: unknown; key?: string }): RowShare[] => store.shares.filter((s) => s.kind === x.kind && live(s)
      && (x.kind === 'GROUP' ? s.key === x.key : String(s.rowId) === String(x.rowId)));
    const shares = of(target);
    const holds = shares.some((s) => keys.includes(s.principalKey));
    const rowKey = target.kind === 'ROW' ? store.groupKeyOf(t, store.rows(t).find((r) => String(r.id) === String(target.rowId)) ?? { id: 0, createdAt: '', updatedAt: '', values: {} }) : null;
    const editor = (list: RowShare[]): boolean => list.some((s) => s.role === 'EDITOR' && keys.includes(s.principalKey));
    const manager = access.exempt || (access.rows === null && !access.denyAll && i.roles.some((r) => this.policies.get(r)?.has(t.logicalId)))
      || editor(shares) || (rowKey !== null && editor(of({ kind: 'GROUP', key: rowKey })));
    const view = (s: RowShare): Json => ({ id: s.id, targetKind: s.kind, rowId: s.rowId, shareGroup: s.group, groupKey: s.key,
      principalType: s.principalKey.startsWith('T:') ? 'TEAM' : s.principalKey.startsWith('C:') ? 'COMPANY' : 'USER',
      principalKey: s.principalKey, role: s.role });
    const lastEditor = (s: RowShare): boolean => s.role === 'EDITOR' && !shares.some((x) => x !== s && x.role === 'EDITOR');
    if (m[1] === 'list') {
      if (!manager && !holds) return { ok: false, status: 404, errors: ["Not found, or you don't have access to it."] };
      return { ok: true, status: 200, data: { shares: shares.map(view) } };
    }
    if (m[1] === 'unshare') {
      const share = store.shares.find((x) => x.id === String(body.shareId))!;
      if (!manager && !keys.includes(share.principalKey)) return { ok: false, status: 404, errors: ["Not found, or you don't have access to it."] };
      if (lastEditor(share)) return { ok: false, status: 409, errors: ["This is the last editor of the shared rows, so it can't be removed. Make someone else an editor first."] };
      store.shares = store.shares.filter((x) => x !== share);
      return { ok: true, status: 200, data: { shares: [] } };
    }
    if (!manager) {
      return holds ? { ok: false, status: 403, errors: ['Only an editor of these rows can share them.'] } : { ok: false, status: 404, errors: ["Not found, or you don't have access to it."] };
    }
    const role = String(body.role ?? 'VIEWER').toUpperCase();
    if (role !== 'VIEWER' && role !== 'EDITOR') return { ok: false, status: 400, errors: ['role must be VIEWER or EDITOR'] };
    const saved: RowShare[] = [];
    for (const p of (body.principals ?? []) as Json[]) {
      const type = String(p?.type ?? '').toUpperCase();
      const key = type === 'TEAM' ? `T:${String(p.teamName ?? p.teamId)}` : type === 'COMPANY' ? 'C:company' : type === 'USER' ? `U:${String(p.userId ?? p.email)}` : null;
      if (!key) return { ok: false, status: 400, errors: ['principal type must be USER, TEAM or COMPANY'] };
      const existing = shares.find((s) => s.principalKey === key);
      if (existing) {
        if (role !== 'EDITOR' && lastEditor(existing)) return { ok: false, status: 409, errors: ["This is the last editor of the shared rows, so it can't become a viewer. Make someone else an editor first."] };
        existing.role = role as RowShare['role'];
        saved.push(existing);
        continue;
      }
      const share: RowShare = { id: `rs_${store.shares.length + 1}`, kind: target.kind, principalKey: key, role: role as RowShare['role'],
        ...(target.kind === 'GROUP' ? { group: t.rowShares.group, key: target.key } : { table: t.logicalId, rowId: target.rowId }) };
      store.shares.push(share);
      saved.push(share);
    }
    return { ok: true, status: 200, data: { shares: saved.map(view) } };
  }

  /** The `autessa.autessadb.query.*` row calls run against the in-memory tables. */
  private sdkTable(f: Frame, path: string, body: Json): Json | undefined {
    const m = /^autessadb\.query\.(query|getData|getSingleRow|insert|update|deleteRow)$/.exec(path);
    if (!m) return undefined;
    const t = this.tableById(body?.tableId);
    if (!t) return { ok: false, status: 404, errors: [`No table with id ${String(body?.tableId)}.`] };
    const access = this.accessFor(f.identity, t);
    try {
      switch (m[1]) {
        case 'query':
        case 'getData':
          return { ok: true, status: 200, data: this.store.query(t, body, access) };
        case 'getSingleRow': {
          const row = this.store.scope(t, access).find((r) => String(r.id) === String(body.rowId));
          return row ? { ok: true, status: 200, data: { row: this.store.wireRow(t, row, access) } } : { ok: false, status: 404, errors: [`Row with ID ${String(body.rowId)} not found`] };
        }
        case 'insert':
          return { ok: true, status: 200, data: { insertedId: this.store.insert(t, body.values, access).id } };
        case 'update': {
          const u = this.store.update(t, body.rowId, body.values, access);
          return { ok: true, status: 200, data: { updatedId: u.newRow.id, oldRow: this.store.flat(t, u.oldRow, access), newRow: this.store.flat(t, u.newRow, access) } };
        }
        default: {
          const byId: Predicate = { whereGroups: [{ conditions: [{ columnName: 'id', operator: 'EQUALS', value: body.rowId }] }] };
          return { ok: true, status: 200, data: { deletedCount: this.store.delete(t, byId, access).length } };
        }
      }
    } catch (e) {
      if (e instanceof DbError) return { ok: false, status: 400, errors: [e.message] };
      throw e;
    }
  }

  // ---------------------------------------------------------------- Native tools

  /** Fills `@@{name}` in a tool's config. An unset lone placeholder means the field wasn't given. */
  private fill(config: Json, vars: Record<string, string>, raw: Record<string, Json>): Json {
    const one = (v: Json): Json => {
      if (typeof v === 'string') {
        const lone = LONE_VAR.exec(v.trim());
        if (lone) {
          const k = lone[1]!;
          if (raw[k] !== undefined && raw[k] !== null && typeof raw[k] === 'object') return raw[k];
          if (k in vars) return vars[k];
          return undefined;
        }
        return v.replace(ANY_VAR, (_m, k: string, d: string | undefined) => vars[k] ?? d ?? '');
      }
      if (Array.isArray(v)) return v.map(one);
      if (v && typeof v === 'object') {
        const out: Json = {};
        for (const k of Object.keys(v)) {
          const x = one(v[k]);
          if (x !== undefined) out[k] = x;
        }
        return out;
      }
      return v;
    };
    return one(config);
  }

  private native(tool: ToolDef, vars: Record<string, string>, raw: Record<string, Json>, identity: Identity): Json {
    const cfg = this.fill(tool.config, vars, raw);
    const by: Frame = { tool, vars, raw, identity, logs: [], response: null, sleptMs: 0, timedOut: false, handles: new Map(), usedSecrets: new Set(), lastInvocationId: null, depth: 0 };
    const type = tool.toolType;
    if (type.startsWith('AUTESSADB_')) return this.dbTool(tool, type, cfg, identity);
    if (type === 'SEND_SMS') {
      if (!cfg.phoneConfigId || !cfg.toPhoneNumber || !cfg.message) return { success: false, errorCode: 'INVALID_CONFIG', errorMessage: 'Missing required fields: phoneConfigId, toPhoneNumber and message' };
      const request = { to: String(cfg.toPhoneNumber), message: String(cfg.message) };
      this.record(by, 'sms', request);
      const s = this.findStub('sms', request);
      const reply = s ? this.replyOf(s, request) : null;
      if (reply?.error) return { success: false, errorCode: String(reply.error.code ?? 'SEND_FAILED'), errorMessage: String(reply.error.message ?? 'stubbed failure') };
      return { success: true, messageId: `msg-${++this.seq}`, status: 'queued', from: '+15550100', to: request.to, segments: 1, ...(reply ?? {}) };
    }
    if (type === 'SEND_EMAIL') {
      const request = { to: String(cfg.recipientEmail ?? ''), cc: cfg.ccEmails ?? [], subject: String(cfg.subject ?? ''), body: String(cfg.messageBody ?? ''), html: cfg.isHtml === true || cfg.isHtml === 'true' };
      this.record(by, 'email', request);
      const s = this.findStub('email', request);
      const reply = s ? this.replyOf(s, request) : null;
      if (reply?.error) return { success: false, errorCode: String(reply.error.code ?? 'SEND_FAILED'), errorMessage: String(reply.error.message ?? 'stubbed failure') };
      return { success: true, ...(reply ?? {}) };
    }
    if (type === 'LLM_CALL') return this.llm(by, '', String(cfg.promptTemplate ?? ''), cfg.maxOutputTokens);
    if (type === 'API_CALL') {
      return this.http(by, String(cfg.method ?? 'GET').toUpperCase(), { endpoint: cfg.url, headers: cfg.headers, body: cfg.body }, null);
    }
    this.record(by, 'tool', { tool: tool.logicalId, type });
    if (this.lenient) return { success: true };
    this.missing(`tool ${tool.logicalId} (${type})`);
    return { error: true, errorCode: 'NOT_STUBBED', errorMessage: `Tool ${tool.logicalId} is a ${type || 'native'} tool. Stub it with stubs.tools in the test case or harness.tool(...).` };
  }

  private emit(table: TableDef, event: string, row: Row, before: Row | null): Row {
    if (this.triggers.get(table.logicalId)?.length) this.events.push({ table, event, row: plainRow(row), before: before ? plainRow(before) : null });
    return row;
  }

  private dbTool(tool: ToolDef, type: string, cfg: Json, identity: Identity): Json {
    const code = type.replace('AUTESSADB_', '').replace('_TABLE', '');
    const fail = (c: string, m: string): Json => ({ error: true, errorCode: c, errorMessage: m });
    const table = this.tableById(cfg.tableId);
    if (!table) return fail('TABLE_ACCESS_DENIED', `Tool ${tool.logicalId} names table "${String(cfg.tableId ?? '')}", which is not in the project.`);
    const access = this.accessFor(identity, table);
    const list = (v: Json): Json => (typeof v === 'string' ? (v.trim() === '' ? undefined : JSON.parse(v)) : v);
    const object = (v: Json): Json => (typeof v === 'string' && v.trim() !== '' ? JSON.parse(v) : v);
    const snapshot = this.store.dump();
    try {
      switch (type) {
        case 'AUTESSADB_QUERY_TABLE':
          return this.store.query(table, { ...cfg, whereGroups: list(cfg.whereGroups), orderBy: list(cfg.orderBy) }, access);
        case 'AUTESSADB_INSERT':
          return { insertedId: this.emit(table, 'INSERT', this.store.insert(table, object(cfg.values), access), null).id, computationStatus: null };
        case 'AUTESSADB_UPDATE': {
          const u = this.store.update(table, cfg.rowId, object(cfg.values), access);
          this.emit(table, 'UPDATE', u.newRow, u.oldRow);
          return { updatedId: u.newRow.id, computationStatus: null, oldRow: this.store.flat(table, u.oldRow, access), newRow: this.store.flat(table, u.newRow, access) };
        }
        case 'AUTESSADB_DELETE': {
          const groups = list(cfg.whereGroups);
          if (!groups || !groups.length) return fail('MISSING_WHERE_GROUPS', 'Delete needs whereGroups.');
          const gone = this.store.delete(table, { whereGroups: groups, groupsLogicalOperator: cfg.groupsLogicalOperator }, access);
          return { tableId: table.id, deletedCount: gone.length, deletedRows: gone.map((r) => this.store.flat(table, r, access)) };
        }
        case 'AUTESSADB_BULK_INSERT': {
          const rows = (list(cfg.rows) ?? []) as Json[];
          const results = rows.map((r, inputIndex) => ({ inputIndex, insertedId: this.emit(table, 'INSERT', this.store.insert(table, r, access), null).id }));
          return { insertedCount: results.length, computationStatus: null, results };
        }
        case 'AUTESSADB_BULK_UPDATE': {
          const rows = (list(cfg.rows ?? cfg.updates) ?? []) as Json[];
          const results = rows.map((r, inputIndex) => ({ inputIndex, updatedId: this.store.update(table, r.rowId ?? r.id, r.values, access).newRow.id }));
          return { updatedCount: results.length, computationStatus: null, results };
        }
        case 'AUTESSADB_BULK_DELETE': {
          const ids = (list(cfg.rowIds ?? cfg.ids) ?? []) as Json[];
          const gone = this.store.delete(table, { whereGroups: [{ conditions: [{ columnName: 'id', operator: 'IN', value: ids }] }] }, access);
          return { deletedCount: gone.length, results: gone.map((r) => ({ rowId: r.id })) };
        }
        default:
          this.missing(`tool ${tool.logicalId} (${type})`);
          return fail('NOT_STUBBED', `Tool ${tool.logicalId} is a ${type} tool, which local tests don't run. Stub it with stubs.tools.`);
      }
    } catch (e) {
      // A failed write leaves nothing behind, as the platform's bulk calls do by default.
      if (type.includes('BULK')) this.store.restore(snapshot);
      if (e instanceof DbError) return fail(`${code}_FAILED`, e.message);
      if (e instanceof SyntaxError) return fail('INVALID_CONFIG', `Failed to build config for tool ${tool.logicalId}: ${e.message}`);
      throw e;
    }
  }

  /** App calls: run a tool for an API caller. Script failures come back as errors on the result. */
  httpTool(toolId: string, variables: Json, as?: string | AsSpec | null): Json {
    const ref = /^\{\{\s*ref:(.+?)\s*\}\}$/.exec(toolId);
    const tool = this.toolsById.get(toolId) ?? this.toolsByLogicalId.get(ref ? ref[1]! : toolId);
    if (!tool) return { errors: [`No tool with id ${toolId}.`] };
    const r = this.run(tool.logicalId, variables ?? {}, as === undefined ? {} : { as });
    if (!r.ok) return { result: r.error, errors: [r.error] };
    return { result: r.response };
  }

  /** An app's agent turn. With `models: 'autessa'` it runs the agent loop on Autessa's models. */
  agentReply(agentId: string, message: string, conversationId?: string): Json {
    const ref = /^\{\{\s*ref:(.+?)\s*\}\}$/.exec(agentId);
    const id = ref ? this.agents.get(ref[1]!)?.id ?? agentId : this.agents.get(agentId)?.id ?? agentId;
    if (this.input.models !== 'autessa') return this.invokeAgent(null, id, message, null, null);
    const agent = this.agentsById.get(id);
    if (!agent) return { success: false, error: `No agent with id ${agentId}.`, errorKind: 'AGENT_NOT_FOUND' };
    const s = this.agentRunner.chat(agent.logicalId, message, { models: 'autessa', ...(conversationId ? { conversationId } : {}) });
    if (s.error) return { success: false, error: s.error, errorKind: s.errorCategory ?? 'AGENT_FAILED' };
    return { success: true, content: s.reply ?? '', conversationId: s.conversationId, toolCalls: s.toolCalls };
  }

  /**
   * Who a `bank.*`, `payments.*` or bank route call acts as, from the run's identity, as the platform's connector
   * rule sees it: a signed-in person (the default owner too), an app's visitor (an app user or an anonymous visitor,
   * through the fixture's `app`, else the project's only app), or a system run with neither.
   */
  private bankCaller(identity: Identity): BankCaller {
    if (identity.kind === 'SYSTEM') return { person: null, app: null };
    if (identity.kind === 'ANONYMOUS' || identity.isAppUser) {
      const named = this.bank.appName();
      const app = named !== undefined
        ? this.apps.find((a) => String(a.logicalId) === named || String(a.name ?? '') === named)
        : this.apps.length === 1 ? this.apps[0] : undefined;
      const names = [app ? String(app.logicalId) : named, app?.name !== undefined ? String(app.name) : undefined].filter((n): n is string => !!n);
      return { person: null, app: names.length ? names : null };
    }
    const ids = [identity.id, identity.email].filter((x): x is string => !!x);
    return { person: { ids, teams: identity.teams }, app: null };
  }

  /** The `autessa.autessadb.*` paths for an app. */
  /** A call the app makes that a dev seed can answer with a stub. */
  httpSdk(path: string, body: Json, as?: string | AsSpec | null): Json {
    return this.sdk({ tool: { logicalId: 'app' }, identity: this.identityOf(as) } as unknown as Frame, path, body);
  }

  httpTable(path: string, body: Json, as?: string | AsSpec | null): Json {
    const ref = /^\{\{\s*ref:(.+?)\s*\}\}$/.exec(String(body?.tableId ?? ''));
    const req = ref ? { ...body, tableId: ref[1] } : body;
    const frame = { tool: { logicalId: 'app' }, identity: this.identityOf(as) } as unknown as Frame;
    return this.sdkTable(frame, path, req);
  }
}

/** Whether a row change fires a trigger. */
export function triggerMatches(condition: Json, event: string, row: Json, before: Json): boolean {
  const wanted = String(condition?.event ?? 'ANY').toUpperCase();
  if (wanted !== 'ANY' && wanted !== event) return false;
  for (const f of condition?.columnFilters ?? []) {
    const v = row[f.columnName];
    const want = cellValue(f.compareValue);
    const op = String(f.operator);
    const ok = op === 'EQUALS' ? String(v) === String(want)
      : op === 'NOT_EQUALS' ? String(v) !== String(want)
      : op === 'NULL' ? v === null || v === undefined
      : op === 'NOT_NULL' ? v !== null && v !== undefined
      : op === 'CHANGED' ? before !== null && JSON.stringify(before[f.columnName]) !== JSON.stringify(v)
      : true;
    if (!ok) return false;
  }
  return true;
}

function contains(text: Json, needle: Json): boolean {
  return String(text).toLowerCase().includes(String(needle).toLowerCase());
}

export function stubMatches(kind: StubKind, when: Json, r: Json): boolean {
  if (when === undefined || when === null) return true;
  switch (kind) {
    case 'llm':
      return (when.userContains === undefined || contains(r.user, when.userContains)) && (when.systemContains === undefined || contains(r.system, when.systemContains));
    case 'agent':
      return (when.agent === undefined || when.agent === r.agent) && (when.messageContains === undefined || contains(r.message, when.messageContains)) && (when.turn === undefined || Number(when.turn) === Number(r.turn ?? 1));
    case 'http':
      return (when.method === undefined || String(when.method).toUpperCase() === r.method) && (when.url === undefined || urlMatches(String(when.url), r.url));
    case 'sms':
    case 'email':
      return when.to === undefined || when.to === r.to;
    case 'tool':
      return when.tool === undefined || when.tool === r.tool;
    default:
      return when.path === undefined || when.path === r.path;
  }
}

export function parseDuration(text: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(text);
  if (!m) throw new Error(`Not a duration: "${text}". Use 500ms, 30s, 5m, 2h or 3d.`);
  return Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'ms' | 's' | 'm' | 'h' | 'd'];
}
