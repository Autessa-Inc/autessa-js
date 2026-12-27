import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { normalizePlaceholders } from './config';
import type { ManifestFile, ManifestV2 } from '@autessa/core';
import type {
  Agent,
  ApiKeyScope,
  App,
  FirewallPolicy,
  Grant,
  Manager,
  McpServer,
  AppKey,
  AuthGate,
  Content,
  ExternalConnector,
  PhoneNumber,
  Project,
} from './constructs';
import {
  refId,
  _refIds as refIds,
  APP_CAPABILITIES,
  appGrantsManifest,
} from './constructs';
import type {
  Alarm,
  AnalyticsShape,
  AnalyticsTable,
  AnalyticsType,
  BucketFeed,
  Archive,
  ChangeLog,
  Check,
  Ref,
  LiveCount,
  Metric,
  NotifyTarget,
  Role,
  Team,
  ScheduledEvent,
  SecretRef,
  Table,
  Tool,
  Trigger,
  Type,
  Webhook,
  UpgradeStep,
  UploadTable,
  WorkQueue,
} from './constructs';

/** A file to upload, addressed by its content hash. */
export interface BuildFile extends ManifestFile {
  /** Absolute path of the bytes on disk. */
  absPath: string;
}

export interface BuildResult {
  manifest: ManifestV2;
  files: BuildFile[];
  /** Parts of the project the build left out, and why. */
  warnings: string[];
  /** Where the output was written (`.autessa/`). */
  outDir: string;
  /** The config builds per stage, so each target needs its own build. */
  stageAware?: boolean;
}

export interface BuildOptions {
  /** Don't run `npm run build` in app folders (use what is already built). */
  skipBuild?: boolean;
  /** Called with progress lines. */
  log?: (line: string) => void;
  /** Where to write output. Default `<projectDir>/.autessa`. */
  outDir?: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.as': 'application/javascript',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
  '.map': 'application/json',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function contentType(path: string): string {
  const i = path.lastIndexOf('.');
  return (i >= 0 && CONTENT_TYPES[path.slice(i).toLowerCase()]) || 'application/octet-stream';
}

/** Kinds the deploy API applies itself: they aren't bundle resources, so they have no dependency entry. */
const NO_DEPENDENCY_ENTRY = new Set(['Trigger', 'Grant', 'Role', 'Team', 'RowLevelSecurity', 'ApiKeyScope', 'AppKey', 'Content', 'UpgradeStep', 'LiveCount', 'ChangeLog', 'Archive', 'BucketFeed', 'Check', 'UploadTable', 'NotifyTarget', 'Metric', 'Alarm']);

export function hashBytes(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function toPosix(p: string): string {
  return p.split(sep).join(posix.sep);
}

class FileCollector {
  readonly files = new Map<string, BuildFile>();
  constructor(private readonly projectDir: string) {}

  /** Adds a project file and returns its manifest entry. */
  add(absPath: string, logicalPath: string): BuildFile {
    if (!existsSync(absPath)) {
      throw new Error(`File not found: ${relative(this.projectDir, absPath) || absPath}`);
    }
    const bytes = readFileSync(absPath);
    const f: BuildFile = {
      path: toPosix(logicalPath),
      hash: hashBytes(bytes),
      size: bytes.byteLength,
      contentType: contentType(logicalPath),
      absPath,
    };
    this.files.set(f.path, f);
    return f;
  }
}

function walk(dir: string, skip?: (relPath: string) => boolean, root: string = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === 'node_modules' || name === '.git') continue;
    const p = join(dir, name);
    if (skip?.(toPosix(relative(root, p)))) continue;
    if (statSync(p).isDirectory()) out.push(...walk(p, skip, root));
    else out.push(p);
  }
  return out;
}

/** Never part of an app's source: the build output, the CDK's output, and the library the platform writes itself. */
function notAppSource(relPath: string): boolean {
  return relPath === 'dist' || relPath === '.autessa' || relPath === 'src/autessa';
}

/**
 * The folder to upload for an app. Autessa builds an app from its source when it publishes (like
 * `autessa app push`), so the default is the source folder. With `outDir`, the app is built here
 * and that output is uploaded as it is, for plain static sites.
 */
export function buildApp(appDir: string, opts: { outDir?: string; skipBuild?: boolean; log?: (l: string) => void }): string {
  if (!opts.outDir) return appDir;
  const pkgPath = join(appDir, 'package.json');
  let hasBuild = false;
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    hasBuild = !!pkg.scripts?.['build'];
  }
  if (hasBuild && !opts.skipBuild) {
    if (!existsSync(join(appDir, 'node_modules'))) {
      opts.log?.(`  installing app dependencies in ${appDir}`);
      runCommand('npm', [existsSync(join(appDir, 'package-lock.json')) ? 'ci' : 'install', '--no-audit', '--no-fund'], appDir);
    }
    opts.log?.(`  building app in ${appDir}`);
    runCommand('npm', ['run', 'build'], appDir);
  }
  const out = join(appDir, opts.outDir);
  if (!existsSync(out)) {
    throw new Error(`App output folder not found: ${out}. Build the app first, or set outDir.`);
  }
  return out;
}

/**
 * Runs a command such as `npm run build`. Windows needs a shell to start `npm.cmd`; there the command goes
 * as one quoted line, since Node deprecates passing an argument list together with `shell: true`.
 */
export function runCommand(cmd: string, args: string[], cwd: string): void {
  const r =
    process.platform === 'win32'
      ? spawnSync([cmd, ...args].map((a) => (/^[\w@./:=-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`)).join(' '), { cwd, stdio: 'inherit', shell: true })
      : spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`"${cmd} ${args.join(' ')}" failed in ${cwd} (exit ${r.status}).`);
}

/**
 * A JSON Schema object's properties as Autessa tool arguments, `{ name: { description, isRequired, argumentSchema } }`:
 * the description defaults to the name, `required` sets isRequired, and the rest of the property is its schema.
 */
export function toolArguments(schema: Record<string, unknown>): Record<string, { description: string; isRequired: boolean; argumentSchema: Record<string, unknown> }> {
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as unknown[]).map(String) : []);
  const props = (schema['properties'] && typeof schema['properties'] === 'object' ? schema['properties'] : {}) as Record<string, unknown>;
  const out: Record<string, { description: string; isRequired: boolean; argumentSchema: Record<string, unknown> }> = {};
  for (const [name, prop0] of Object.entries(props)) {
    const { description, ...rest } = (prop0 && typeof prop0 === 'object' ? prop0 : {}) as Record<string, unknown>;
    out[name] = {
      description: typeof description === 'string' && description ? description : name,
      isRequired: required.has(name),
      argumentSchema: Object.keys(rest).length ? rest : { type: 'string' },
    };
  }
  return out;
}

function compact<T extends Record<string, unknown>>(o: T): T {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

type Json = Record<string, unknown>;

function authGateEntry({ verifierTool, ...gate }: AuthGate): Json {
  return compact({ enabled: true, ...gate, verifierToolId: refId(verifierTool) });
}

/** Resource lists the deploy API applies, in manifest order. */
const RESOURCE_KINDS = ['secretRefs', 'tables', 'types', 'tools', 'agents', 'managers', 'scheduledEvents', 'webhooks', 'mcpServers', 'externalConnectors', 'phoneNumbers', 'appKeys', 'workQueues', 'content', 'upgradeSteps', 'liveCounts', 'changeLogs', 'bucketFeeds', 'checks', 'uploadTables', 'notifyTargets', 'metrics', 'alarms', 'archives'] as const;
type ResourceLists = Record<(typeof RESOURCE_KINDS)[number], Json[]>;

const TRIGGER_EVENTS: Record<string, string> = { ROW_INSERTED: 'INSERT', ROW_UPDATED: 'UPDATE', ROW_DELETED: 'DELETE', ROW_CHANGED: 'ANY' };

/**
 * A column's default as the platform stores a value: `{columnType, integerValue | textValue | ...}`. A value already in
 * that shape (an object, such as `{ columnType: 'SHORT_TEXT', variableValue: '{{x}}' }`) is kept as it is.
 */
function columnValue(type: string, v: unknown, where: string): Json {
  if (v === null || v === undefined) return { columnType: type };
  if (typeof v === 'object' && !Array.isArray(v)) return { ...(v as Json) };
  const number = (whole: boolean): number => {
    const text = String(v).trim();
    const n = typeof v === 'number' ? v : whole && !/^[+-]?\d+$/.test(text) ? NaN : text === '' ? NaN : Number(text);
    if (!Number.isFinite(n)) throw new Error(`${where}: default ${String(v)} is not a number.`);
    return whole ? Math.trunc(n) : n;
  };
  if (type === 'INTEGER') return { columnType: type, integerValue: number(true) };
  if (type === 'FLOAT') return { columnType: type, floatValue: number(false) };
  if (type === 'BOOLEAN') return { columnType: type, booleanValue: v === true || String(v).trim().toLowerCase() === 'true' };
  if (type === 'MULTI_SELECT') return { columnType: type, multiSelectValue: Array.isArray(v) ? v.map(String) : [String(v)] };
  return { columnType: type, textValue: String(v) };
}

/** A table's columns, in the AutessaDB schema shape (`columnDefinitions`). */
function tableSchema(t: Table, triggers: Json[]): Json {
  const p = t.props;
  const vectorize = new Set(p.vectorize ?? []);
  return compact({
    tableName: p.name ?? t.logicalId,
    dbType: p.knowledgeBase ? 'KNOWLEDGE_BASE' : undefined,
    columnDefinitions: p.columns.map((c) =>
      compact({
        columnName: c.name,
        columnType: c.type,
        columnComment: c.comment,
        required: c.nullable === false ? true : undefined,
        defaultValue: c.default !== undefined ? columnValue(c.type, c.default, `Table ${t.logicalId}, column "${c.name}"`) : undefined,
        indexed: c.indexed,
        masked: c.masked,
        wordSearch: c.wordSearch,
        integerBits: c.integerBits,
        isForeignKey: c.references !== undefined ? true : undefined,
        foreignKeyTableId: c.references !== undefined ? refId(c.references) : undefined,
        sensitive: c.sensitive,
        allowedValues: c.options,
        vectorizeField: vectorize.has(c.name) ? true : undefined,
      }),
    ),
    indexes: p.indexes,
    tags: p.tags,
    appendOnly: p.appendOnly,
    rowShares: p.rowShares ? compact({ group: p.rowShares.group, groupColumn: p.rowShares.groupColumn }) : undefined,
    dbTriggers: triggers.length ? triggers : undefined,
  });
}

const ANALYTICS_COLUMN_TYPES: Record<AnalyticsType, string> = {
  STRING: 'LONG_TEXT',
  JSON: 'LONG_TEXT',
  STRING_LIST: 'LONG_TEXT',
  STRUCT: 'LONG_TEXT',
  ARRAY: 'LONG_TEXT',
  MAP: 'LONG_TEXT',
  IP: 'SHORT_TEXT',
  LONG: 'INTEGER',
  INT: 'INTEGER',
  DOUBLE: 'FLOAT',
  DECIMAL: 'FLOAT',
  BOOLEAN: 'BOOLEAN',
  DATE: 'DATETIME',
  TIMESTAMP: 'DATETIME',
  TIMESTAMPTZ: 'DATETIME',
};

function analyticsShape(s: AnalyticsShape): Json {
  return compact({
    type: s.type,
    precision: s.precision,
    scale: s.scale,
    fields: s.fields?.map((f) => compact({ name: f.name, analytics: analyticsShape(f), sourceName: f.sourceName })),
    elementType: s.elementType ? analyticsShape(s.elementType) : undefined,
    valueType: s.valueType ? analyticsShape(s.valueType) : undefined,
    sourceFormat: s.sourceFormat,
  });
}

function analyticsTableSchema(t: AnalyticsTable): Json {
  const p = t.props;
  const layout = compact({
    sqlName: p.sqlName,
    partitionSpec: p.partitionBy?.map((f) => compact({ column: f.column, transform: f.transform ?? 'IDENTITY', width: f.width })),
    sortOrder: p.sortBy?.map((f) => compact({ column: f.column, direction: f.direction ?? 'ASC', nullOrder: f.nullOrder })),
  });
  return compact({
    tableName: p.name ?? t.logicalId,
    dbType: 'ANALYTICS',
    columnDefinitions: p.columns.map((c) =>
      compact({
        columnName: c.name,
        columnType: ANALYTICS_COLUMN_TYPES[c.type],
        columnComment: c.comment,
        required: c.nullable === false ? true : undefined,
        masked: c.masked,
        analytics: compact({ ...analyticsShape(c), synonyms: c.synonyms, pii: c.pii, unit: c.unit, sourceName: c.sourceName }),
      }),
    ),
    analytics: Object.keys(layout).length ? layout : undefined,
  });
}

/** A trigger's action in the shape AutessaDB stores: the target's logicalId in its execution request, swapped for the real id at deploy. */
function triggerTarget(config: Record<string, unknown> | undefined, request: string, idField: string, id: string | undefined): Json {
  return { ...(config ?? {}), [request]: { ...((config?.[request] as Json | undefined) ?? {}), [idField]: id } };
}

/** The same id on every deploy, so an existing table gets the trigger once and later deploys update it in place. */
function triggerIdOf(logicalId: string): string {
  const h = createHash('sha256').update(`autessa.trigger:${logicalId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function triggerDef(t: Trigger): Json {
  const p = t.props;
  const a = p.action;
  const triggerType = 'tool' in a ? 'INVOKE_TOOL' : 'agent' in a ? 'INVOKE_AGENT' : 'manager' in a ? 'INVOKE_MANAGER' : 'UPDATE_AUTESSADB';
  return compact({
    triggerId: triggerIdOf(t.logicalId),
    triggerName: p.name ?? t.logicalId,
    description: p.description,
    triggerType,
    condition: p.condition ?? { event: TRIGGER_EVENTS[p.type!.toUpperCase()] ?? p.type!.toUpperCase() },
    enabled: p.enabled ?? true,
    priority: p.priority,
    invokeToolActionConfig: 'tool' in a ? triggerTarget(a.config, 'toolExecutionRequest', 'toolId', refId(a.tool)) : undefined,
    invokeAgentActionConfig: 'agent' in a ? triggerTarget(a.config, 'agentExecutionRequest', 'agentId', refId(a.agent)) : undefined,
    invokeManagerActionConfig: 'manager' in a ? triggerTarget(a.config, 'managerExecutionRequest', 'managerId', refId(a.manager)) : undefined,
    updateDbActionConfig: 'updateDb' in a ? a.updateDb : undefined,
  });
}

/** A PhoneNumber in the manifest shape: `number` or `requirement`, and routing `agentRef` or `externalAgent`. */
function phoneNumberEntry(n: PhoneNumber): Json {
  const p = n.props;
  let routing: Json | undefined;
  if (p.routing && 'agent' in p.routing) routing = { agentRef: refId(p.routing.agent) };
  else if (p.routing) {
    const { authSecret, ...ext } = p.routing.externalAgent;
    routing = { externalAgent: compact({ ...ext, authSecretRef: refId(authSecret) }) };
  }
  return compact({
    logicalId: n.logicalId,
    number: p.number,
    requirement: p.requirement ? compact({ country: p.requirement.country ?? 'US', areaCode: p.requirement.areaCode, capabilities: p.requirement.capabilities }) : undefined,
    routing,
    voice: p.voice,
    greeting: p.greeting,
  });
}

/** Adds an app's built files (uploaded as `apps/<id>/...`) and returns their paths relative to the app. */
function appFilesOf(files: FileCollector, logicalId: string, out: string, source: boolean): Array<{ path: string; hash: string; size?: number }> {
  const prefix = `apps/${logicalId}/`;
  return walk(out, source ? notAppSource : undefined)
    .map((abs) => files.add(abs, posix.join('apps', logicalId, toPosix(relative(out, abs)))))
    .map((f) => compact({ path: f.path.slice(prefix.length), hash: f.hash, size: f.size }));
}

const DEFAULT_APP_ENTRY = 'index.html';
const ALL_TABLES = 'TABLE';

/** Case, dashes and underscores don't matter when a permission names a table. */
function squash(logicalId: string): string {
  return logicalId.replace(/[-_]/g, '').toUpperCase();
}

/** What a project can name with `{{ref:...}}`. */
const REFERABLE_KINDS = ['tables', 'tools', 'agents', 'managers', 'scheduledEvents', 'webhooks', 'mcpServers', 'externalConnectors', 'workQueues'];
const REF_TOKEN = /\{\{\s*ref:([A-Za-z][A-Za-z0-9_.-]*)\s*\}\}/g;

/** The logicalIds a text's `{{ref:...}}` tokens name. */
export function referencesIn(text: string): string[] {
  return [...new Set([...text.matchAll(REF_TOKEN)].map((m) => m[1]!))];
}

/**
 * Refuses a `{{ref:...}}` that names nothing in the project, in a tool (its settings and its source)
 * or in an app's files. The deploy API refuses these too, but for an app only partway through the deploy.
 */
function checkReferences(manifest: ManifestV2, files: BuildFile[]): void {
  const m = manifest as unknown as { resources?: Record<string, Json[]>; apps?: Json[] };
  const known = new Set([...REFERABLE_KINDS.flatMap((k) => m.resources?.[k] ?? []), ...(m.apps ?? [])].map((r) => r['logicalId']));
  const byHash = new Map(files.map((f) => [f.hash, f]));
  // latin1: the tokens are ASCII, and an app's binary files must not fail to decode.
  const textOf = (hash: unknown): string => {
    const f = byHash.get(String(hash));
    return f ? readFileSync(f.absPath).toString('latin1') : '';
  };
  const problems: string[] = [];
  const check = (where: string, text: string): void => {
    for (const name of referencesIn(text)) {
      if (!known.has(name)) problems.push(`${where} names {{ref:${name}}}, which is not a project table, tool, agent, manager, schedule, webhook, MCP server, work queue or app.`);
    }
  };
  for (const t of m.resources?.['tools'] ?? []) {
    const where = `Tool "${t['logicalId']}"`;
    check(where, JSON.stringify(t));
    check(where, textOf((t['source'] as Json | undefined)?.['hash']));
  }
  for (const a of m.apps ?? []) {
    for (const f of (a['files'] as Json[] | undefined) ?? []) check(`App "${a['logicalId']}", file ${f['path']},`, textOf(f['hash']));
  }
  if (problems.length) throw new Error(problems.join(' '));
}

/** Most values one side of a directory rule may list (departments plus titles), and the longest value. */
const DIRECTORY_MAX_VALUES = 100;
const DIRECTORY_MAX_LENGTH = 255;
const EMAIL = /^[^@\s]+@[^@\s]+$/;

/** Problems with one team's `directory` rule; it must name at least one value, on a side that names one. */
function directoryProblems(id: string, directory: unknown): string[] {
  if (!directory || typeof directory !== 'object' || Array.isArray(directory)) return [`Team ${id}: directory must be { members?, leads? }.`];
  const out: string[] = [];
  const rule = directory as Json;
  for (const k of Object.keys(rule)) if (k !== 'members' && k !== 'leads') out.push(`Team ${id}: directory has no "${k}". It takes members and leads.`);
  let sides = 0;
  for (const side of ['members', 'leads']) {
    const match = rule[side];
    if (match === undefined) continue;
    sides++;
    if (!match || typeof match !== 'object' || Array.isArray(match)) {
      out.push(`Team ${id}: directory ${side} must be { departments?, titles? }.`);
      continue;
    }
    let count = 0;
    for (const k of Object.keys(match)) if (k !== 'departments' && k !== 'titles') out.push(`Team ${id}: directory ${side} has no "${k}". It takes departments and titles.`);
    for (const field of ['departments', 'titles']) {
      const values = (match as Json)[field];
      if (values === undefined) continue;
      if (!Array.isArray(values)) {
        out.push(`Team ${id}: directory ${side}.${field} must be a list.`);
        continue;
      }
      const seen = new Set<string>();
      for (const v of values) {
        const text = typeof v === 'string' ? v.trim() : '';
        if (!text) out.push(`Team ${id}: directory ${side}.${field} has an empty value.`);
        else if (text.length > DIRECTORY_MAX_LENGTH) out.push(`Team ${id}: a directory ${side}.${field} value is longer than ${DIRECTORY_MAX_LENGTH} characters.`);
        else if (seen.has(text.toLowerCase())) out.push(`Team ${id}: directory ${side}.${field} lists "${text}" twice.`);
        else seen.add(text.toLowerCase());
      }
      count += values.length;
    }
    if (count === 0) out.push(`Team ${id}: directory ${side} names no department or title.`);
    if (count > DIRECTORY_MAX_VALUES) out.push(`Team ${id}: directory ${side} may list at most ${DIRECTORY_MAX_VALUES} values.`);
  }
  if (sides === 0) out.push(`Team ${id}: a directory rule needs at least one department or title, for members or for leads.`);
  return out;
}

/**
 * Refuses project teams the deploy API would: a team needs a name, no two teams share a name (roles and grants name a
 * team by it), `managedBy` names a project team (the team itself is allowed), `leads` are email addresses, a directory
 * rule names at least one department or title, and someone runs the team: `leads`, `managedBy`, or a directory rule
 * with a `leads` side.
 */
function checkTeams(manifest: ManifestV2): void {
  const teams = ((manifest as unknown as { permissions?: { teams?: Json[] } }).permissions?.teams ?? []);
  const ids = new Set(teams.map((t) => String(t['logicalId'])));
  const byName = new Map<string, string>();
  const problems: string[] = [];
  for (const t of teams) {
    const id = String(t['logicalId']);
    const name = typeof t['name'] === 'string' ? t['name'].trim() : '';
    if (!name) throw new Error(`Team ${id} needs a name.`);
    const other = byName.get(name.toLowerCase());
    if (other !== undefined) throw new Error(`Teams ${other} and ${id} are both named "${name}". Roles and grants name a team by its name, so each needs its own.`);
    byName.set(name.toLowerCase(), id);
    const managedBy = t['managedBy'];
    if (managedBy !== undefined && !ids.has(String(managedBy))) {
      throw new Error(`Team ${id}: managedBy names "${String(managedBy)}", which isn't a project team. Name a Team in this project, or the team itself.`);
    }
    const leads = t['leads'];
    if (leads !== undefined && !Array.isArray(leads)) problems.push(`Team ${id}: leads must be a list of email addresses.`);
    const seen = new Set<string>();
    for (const e of Array.isArray(leads) ? leads : []) {
      const email = typeof e === 'string' ? e.trim() : '';
      // A {{variable}} is filled in at deploy, so it can't be checked here.
      if (!/\{\{.*\}\}/.test(email) && !EMAIL.test(email)) problems.push(`Team ${id}: leads lists "${String(e)}", which isn't an email address.`);
      else if (seen.has(email.toLowerCase())) problems.push(`Team ${id}: leads lists "${email}" twice.`);
      else seen.add(email.toLowerCase());
    }
    if (t['directory'] !== undefined) problems.push(...directoryProblems(id, t['directory']));
    const directoryLeads = (t['directory'] as Json | undefined)?.['leads'];
    if (!(Array.isArray(leads) && leads.length) && managedBy === undefined && directoryLeads === undefined) {
      problems.push(`Team ${id} would have nobody to run it: give it leads (company members' emails), a managedBy team, or a directory rule with a leads side.`);
    }
  }
  if (problems.length) throw new Error(problems.join(' '));
}

/**
 * Why the deploy API refused a grant on a work queue, up to 0.4.0.
 *
 * @deprecated Work queues are shared like any other resource now: a grant may name one, and the build no longer refuses
 * it. A queue a deploy creates is private (to the person deploying, company admins and what the project's grants share
 * it with), so grant `USE` on it to whoever runs the tools that add its work. Kept so 0.4.0 code still compiles; it will
 * be removed in a later release.
 */
export const WORK_QUEUE_GRANT_REFUSAL = (id: string): string =>
  `A grant names work queue "${id}". Work queues have no sharing: anyone in the company may add work to one, and each item runs as the person who added it, so grant USE on the tools its items run instead.`;

/** Resource kinds that have no sharing, so no grant may name them. */
const UNSHARED_KINDS = ['content', 'upgradeSteps', 'liveCounts', 'changeLogs', 'bucketFeeds', 'checks', 'uploadTables', 'notifyTargets', 'metrics', 'alarms', 'archives'];
/** Why the deploy API refuses a level on a secretRef: Secrets are shared for use, or for Reveal on a revealable one. */
const SECRET_GRANT_LEVELS = 'Secrets are shared for use: give USE, or REVEAL on a secret marked revealable. Manage a secret in Autessa.';
/** Why the deploy API refuses a level on an app key, which is use-only. */
const APP_KEY_GRANT_LEVELS = 'App keys are use-only: give USE. Nobody can view, rotate or widen a key through a grant.';
/** Why the deploy API refuses REVEAL on anything but a secretRef. */
const REVEAL_ONLY_SECRETS = 'REVEAL is only for secretRefs.';

/**
 * Why the deploy API would refuse a grant of `level` on resource `id` of `kind`, or undefined. A secretRef takes VIEW or
 * USE (READ and WRITE are the same: Use) or REVEAL; an app key takes VIEW or USE; REVEAL is only for secretRefs; and
 * content, upgrade steps, live counts, change logs, bucket feeds, checks, upload tables, notify targets, metrics and
 * alarms have no sharing. Whether a secret is sealed is known only in the tenant: the deploy preview refuses REVEAL on one.
 */
function grantRefusal(id: string, kind: string | undefined, level: unknown): string | undefined {
  if (kind !== undefined && UNSHARED_KINDS.includes(kind)) {
    return `A grant names "${id}" (${kind}), which has no sharing. Grants can name types, secretRefs, appKeys, phoneNumbers and workQueues among the project's other resources.`;
  }
  const l = typeof level === 'string' ? level.trim().toUpperCase() : '';
  if (kind === 'secretRefs') return ['VIEW', 'READ', 'USE', 'WRITE', 'REVEAL'].includes(l) ? undefined : `Grant on "${id}": ${SECRET_GRANT_LEVELS}`;
  if (kind === 'appKeys') return ['VIEW', 'READ', 'USE', 'WRITE'].includes(l) ? undefined : `Grant on "${id}": ${APP_KEY_GRANT_LEVELS}`;
  return l === 'REVEAL' ? `Grant on "${id}": ${REVEAL_ONLY_SECRETS}` : undefined;
}

/** Refuses a grant the deploy API would: a level the resource's kind doesn't offer, or a kind with no sharing. */
function checkGrants(manifest: ManifestV2): void {
  const m = manifest as unknown as { resources?: Record<string, Json[]>; permissions?: { grants?: Json[] } };
  const kindOf = new Map<string, string>();
  for (const [kind, list] of Object.entries(m.resources ?? {})) for (const e of list ?? []) kindOf.set(String(e['logicalId']), kind);
  const problems = (m.permissions?.grants ?? [])
    .map((g) => grantRefusal(String(g['resource']), kindOf.get(String(g['resource'])), g['level']))
    .filter((p): p is string => p !== undefined);
  if (problems.length) throw new Error(problems.join(' '));
}

/** Refuses an app capability the deploy API doesn't know, or one listed twice. */
function checkAppCapabilities(manifest: ManifestV2): void {
  const problems: string[] = [];
  for (const a of ((manifest as unknown as { apps?: Json[] }).apps ?? [])) {
    const caps = a['capabilities'];
    if (caps === undefined) continue;
    const id = String(a['logicalId']);
    if (!Array.isArray(caps)) {
      problems.push(`App ${id}: capabilities must be a list.`);
      continue;
    }
    const seen = new Set<string>();
    for (const c of caps) {
      if (!(APP_CAPABILITIES as readonly unknown[]).includes(c)) problems.push(`App ${id}: "${String(c)}" is not an app capability. Use ${APP_CAPABILITIES.join(', ')}.`);
      else if (seen.has(String(c))) problems.push(`App ${id}: capabilities lists ${String(c)} twice.`);
      else seen.add(String(c));
    }
  }
  if (problems.length) throw new Error(problems.join(' '));
}

/** Refuses a role's permission strings here, the way the deploy API would, so it isn't a 400 at deploy. */
function checkRolePermissions(manifest: ManifestV2, warn: (w: string) => void = () => {}): void {
  const m = manifest as unknown as { resources?: { tables?: Json[] }; permissions?: { roles?: Json[]; rowLevelSecurity?: Json[] } };
  const tables = new Map((m.resources?.tables ?? []).map((t) => [squash(String(t['logicalId'])), t]));
  for (const role of m.permissions?.roles ?? []) {
    const written = [
      ...((role['tablePolicies'] as Json[] | undefined) ?? []),
      ...(m.permissions?.rowLevelSecurity ?? []).filter((p) => p['role'] === role['logicalId']),
    ];
    const policies = new Set(written.map((p) => p['table']));
    // A written-out policy that writes: every masked column it can write needs a rule saying whether the role reads it.
    for (const p of written) {
      const ops = (p['operations'] as string[] | undefined);
      const writes = p['writeCheck'] !== undefined || ops?.some((o) => o === 'WRITE') === true;
      if (!writes) continue;
      const t = tables.get(squash(String(p['table'])));
      if (!t) continue;
      const rules = new Map(((p['columnRules'] as Json[] | undefined) ?? []).map((r) => [String(r['columnName']), r]));
      const blind = maskedColumnsOf(t).filter((c) => {
        const r = rules.get(c);
        return !r || (r['writable'] !== false && String(r['visibility'] ?? '').toUpperCase() !== 'VISIBLE');
      });
      if (blind.length) warn(maskedWriterError(String(role['logicalId']), String(t['logicalId']), blind));
    }
    for (const raw of (role['permissions'] as string[] | undefined) ?? []) {
      const permission = String(raw).trim().toUpperCase();
      const suffix = permission.endsWith('_WRITE') ? '_WRITE' : permission.endsWith('_READ') ? '_READ' : undefined;
      const table = suffix ? permission.slice(0, -suffix.length) : '';
      if (!suffix || (table !== ALL_TABLES && !tables.has(squash(table)))) {
        throw new Error(`Role ${role['logicalId']}: permission "${raw}" must be <table>_READ or <table>_WRITE, where <table> is a table in this project, or TABLE for all of them.`);
      }
      if (suffix === '_WRITE') {
        for (const t of table === ALL_TABLES ? tables.values() : [tables.get(squash(table))!]) {
          if (policies.has(t['logicalId'])) continue;
          const masked = maskedColumnsOf(t);
          if (masked.length) warn(maskedWriterError(String(role['logicalId']), String(t['logicalId']), masked));
        }
        continue;
      }
      // A read-only policy names every column.
      for (const t of table === ALL_TABLES ? tables.values() : [tables.get(squash(table))!]) {
        const columns = (t['schema'] as { columnDefinitions?: unknown[] } | undefined)?.columnDefinitions;
        if (!policies.has(t['logicalId']) && !columns?.length) {
          throw new Error(`Role ${role['logicalId']}: table "${t['logicalId']}" lists no columns, so it can't be made read-only. Write out its table policy.`);
        }
      }
    }
  }
}

function maskedColumnsOf(t: Json): string[] {
  const columns = ((t['schema'] as { columnDefinitions?: Json[] } | undefined)?.columnDefinitions ?? []);
  return columns.filter((c) => c['masked'] === true).map((c) => String(c['columnName']));
}

/**
 * A role that can write a masked column it can't read: it sees the placeholder, and saving the row writes the
 * placeholder (or an empty value) over the real one. Masked columns read masked unless a rule makes them VISIBLE.
 */
function maskedWriterError(role: string, table: string, columns: string[]): string {
  return `Role ${role}: it can write the masked column${columns.length > 1 ? 's' : ''} ${columns.map((c) => `"${c}"`).join(', ')} `
    + `of table "${table}" but reads ${columns.length > 1 ? 'them' : 'it'} masked, so an app that saves the whole row it read `
    + `writes the placeholder over the real value. Give the table a rowLevelSecurity policy for this role with a column rule for each: visibility VISIBLE `
    + `to read and write it, or writable: false to leave it unread and unchanged.`;
}

/** The name a project metric can't take: the platform's own count of alarms. */
const RESERVED_METRIC_NAMES = ['ProjectAlarmsInAlarm'];

/**
 * Refuses metrics and alarms the deploy API would: too many, two metrics with one name, a name the platform keeps, and an
 * alarm that watches no declared metric or a dimension its metric doesn't have.
 */
function checkProjectMetrics(manifest: ManifestV2): void {
  const res = (manifest as unknown as { resources?: { metrics?: Json[]; alarms?: Json[] } }).resources ?? {};
  const metrics = res.metrics ?? [];
  const alarms = res.alarms ?? [];
  if (metrics.length > 50) throw new Error(`The project declares ${metrics.length} metrics; at most 50.`);
  if (alarms.length > 50) throw new Error(`The project declares ${alarms.length} alarms; at most 50.`);
  const nameOf = (m: Json): string => String(m['name'] ?? m['logicalId']);
  const byName = new Map<string, Json>();
  for (const m of metrics) {
    const name = nameOf(m);
    if (RESERVED_METRIC_NAMES.some((r) => r.toLowerCase() === name.toLowerCase())) {
      throw new Error(`Metric "${String(m['logicalId'])}": "${name}" is a name the platform keeps for its own metrics. Pick another.`);
    }
    if (byName.has(name.toLowerCase())) throw new Error(`Two metrics are named "${name}".`);
    byName.set(name.toLowerCase(), m);
  }
  for (const a of alarms) {
    const watched = String(a['metric']);
    const m = metrics.find((x) => nameOf(x) === watched) ?? metrics.find((x) => x['logicalId'] === watched);
    if (!m) throw new Error(`Alarm "${String(a['logicalId'])}" watches "${watched}", which isn't one of the project's metrics.`);
    const dims = (m['dimensions'] as string[] | undefined) ?? [];
    for (const dim of Object.keys((a['dimensions'] as Json | undefined) ?? {})) {
      if (!dims.includes(dim)) throw new Error(`Alarm "${String(a['logicalId'])}": the metric "${nameOf(m)}" has no dimension "${dim}".`);
    }
  }
}

/**
 * Upload keys act with nobody behind them, so the deploy API holds the role they act under (`actsAs`) to the narrowest
 * shape: a project role nobody holds, whose only access is writing the upload table, in one policy. Refused here first.
 */
function checkUploadKeyRoles(manifest: ManifestV2): void {
  const m = manifest as unknown as { resources?: { uploadTables?: Json[] }; permissions?: { roles?: Json[]; rowLevelSecurity?: Json[] } };
  const roles = new Map((m.permissions?.roles ?? []).map((r) => [String(r['logicalId']), r]));
  const rls = m.permissions?.rowLevelSecurity ?? [];
  for (const u of m.resources?.uploadTables ?? []) {
    const keys = u['uploadKeys'] as { managedBy?: string; actsAs?: string } | undefined;
    if (!keys) continue;
    const where = `Upload table "${String(u['logicalId'])}": uploadKeys `;
    const table = String(u['table']);
    if (!u['uploadKeysOnly']) throw new Error(`${where}needs uploadKeysOnly, so its keys can only send files.`);
    if (keys.managedBy === keys.actsAs) throw new Error(`${where}needs two roles: the keys can't act under the role of the people who make them.`);
    if (!roles.has(String(keys.managedBy))) throw new Error(`${where}managedBy names "${String(keys.managedBy)}", which isn't a project role.`);
    const role = roles.get(String(keys.actsAs));
    if (!role) throw new Error(`${where}actsAs names "${String(keys.actsAs)}", which isn't a project role.`);
    const narrow = `${where}actsAs role "${String(keys.actsAs)}" must be only "${table}_WRITE": `;
    if (((role['assignments'] as unknown[] | undefined) ?? []).length || role['members']) throw new Error(`${narrow}nobody may hold it but the keys.`);
    const permissions = (role['permissions'] as string[] | undefined) ?? [];
    for (const p of permissions) {
      if (squash(p.trim()) !== squash(`${table}_WRITE`)) throw new Error(`${narrow}it also has "${p}".`);
    }
    const policies = (role['tablePolicies'] as Json[] | undefined) ?? [];
    for (const tp of policies) if (tp['table'] !== table) throw new Error(`${narrow}it also reaches table "${String(tp['table'])}".`);
    if (policies.length > 1) throw new Error(`${narrow}it has more than one policy.`);
    const own = rls.filter((r) => r['role'] === keys.actsAs);
    for (const r of own) if (r['table'] !== table) throw new Error(`${narrow}rowLevelSecurity gives it table "${String(r['table'])}".`);
    if (!policies.length && !permissions.length && !own.length) throw new Error(`${narrow}it has no policy, so its keys couldn't add a file.`);
  }
}

function manifestFiles(files: FileCollector): { list: BuildFile[]; refs: Array<{ path: string; hash: string; size?: number }> } {
  const list = [...files.files.values()].sort((a, b) => a.path.localeCompare(b.path));
  return { list, refs: list.map((f) => compact({ path: f.path, hash: f.hash, size: f.size })) };
}

/**
 * Converts a Project into Manifest v2 (the deploy API's shape) and the list of files it needs.
 * Does not write anything.
 */
export function projectToManifest(project: Project, projectDir: string, opts: BuildOptions = {}): { manifest: ManifestV2; files: BuildFile[]; warnings: string[] } {
  const files = new FileCollector(projectDir);
  const warnings: string[] = [];
  const warn = (w: string): void => {
    warnings.push(w);
    opts.log?.(`  warning: ${w}`);
  };
  const r = Object.fromEntries(RESOURCE_KINDS.map((k) => [k, [] as Json[]])) as ResourceLists;
  const apps: Json[] = [];
  const permissions = { roles: [] as Json[], teams: [] as Json[], grants: [] as Json[], rowLevelSecurity: [] as Json[], apiKeyScopes: [] as Json[], roleOnlyTables: [] as string[] };
  const firewallPolicies: Json[] = [];
  const deps: Record<string, string[]> = {};
  const triggersByTable = new Map<string, Trigger[]>();
  const policiesUsed = new Set<string>();

  for (const res0 of project.resources) {
    if (res0.kind === 'Trigger') {
      const t = res0 as Trigger;
      const table = refId(t.props.table)!;
      triggersByTable.set(table, [...(triggersByTable.get(table) ?? []), t]);
    }
  }

  for (const res0 of project.resources) {
    const d = res0.dependencies();
    for (const id of d) {
      if (!project.find(id)) throw new Error(`${res0.kind} ${res0.logicalId} refers to "${id}", which is not in the project.`);
    }
    if (d.length && !NO_DEPENDENCY_ENTRY.has(res0.kind)) deps[res0.logicalId] = [...new Set(d)];

    if (res0.kind === 'Table') {
      const res = res0 as Table;
      const triggers = triggersByTable.get(res.logicalId) ?? [];
      r.tables.push(compact({
        logicalId: res.logicalId,
        schema: tableSchema(res, triggers.map(triggerDef)),
        seedData: res.props.seedData,
        triggerRefs: triggers.length ? triggers.map((t) => t.logicalId) : undefined,
      }));
      permissions.rowLevelSecurity.push(...res.rlsPolicies());
      if (res.props.roleOnly) permissions.roleOnlyTables.push(res.logicalId);
    } else if (res0.kind === 'AnalyticsTable') {
      const res = res0 as AnalyticsTable;
      r.tables.push({ logicalId: res.logicalId, schema: analyticsTableSchema(res) });
      permissions.rowLevelSecurity.push(...res.rlsPolicies());
    } else if (res0.kind === 'Trigger') {
      // Written into its table's schema (dbTriggers) above.
    } else if (res0.kind === 'Type') {
      const res = res0 as Type;
      const p = res.props;
      const f = p.source ? files.add(resolve(projectDir, p.source), p.source) : undefined;
      r.types.push(compact({
        logicalId: res.logicalId,
        name: p.name ?? res.logicalId,
        description: p.description,
        source: f ? { path: f.path, hash: f.hash } : undefined,
        script: f ? undefined : p.script,
      }));
    } else if (res0.kind === 'Tool') {
      const res = res0 as Tool;
      const p = res.props;
      const f = p.source ? files.add(resolve(projectDir, p.source), p.source) : undefined;
      const gate = p.authGate;
      // Autessa stores a tool's inputs as `arguments`; inputSchema alone deploys a tool an agent can't call.
      const args = p.inputSchema && !(p.tool && 'arguments' in p.tool) ? toolArguments(p.inputSchema) : undefined;
      r.tools.push(compact({
        logicalId: res.logicalId,
        tool: compact({
          name: p.name ?? res.logicalId, description: p.description, inputSchema: p.inputSchema, outputSchema: p.outputSchema,
          ...(args ? { arguments: args } : {}), ...(p.tool ?? {}),
          authGate: gate ? authGateEntry(gate) : undefined,
        }),
        source: f ? { path: f.path, hash: f.hash } : undefined,
        connectorRefs: p.connectors?.length ? refIds(p.connectors) : undefined,
      }));
    } else if (res0.kind === 'Agent') {
      const res = res0 as Agent;
      const p = res.props;
      const policy = refId(p.firewallPolicy);
      if (policy) {
        const fp = project.find(policy);
        if (!fp || fp.kind !== 'FirewallPolicy') throw new Error(`Agent ${res.logicalId}: firewallPolicy "${policy}" is not a FirewallPolicy in the project.`);
        policiesUsed.add(policy);
        firewallPolicies.push({ logicalId: `${policy}.${res.logicalId}`, agent: res.logicalId, setting: (fp as FirewallPolicy).props.policy });
      }
      // The agent's own `tools` is what attaches them: each toolId is swapped for the real id at deploy.
      const toolRefs = refIds(p.tools);
      // The deploy reads the agent's name from `agent`; a top-level name is ignored.
      const agent = { name: p.name ?? res.logicalId, ...(res.settings() ?? {}), ...(toolRefs?.length ? { tools: toolRefs.map((toolId) => ({ toolId })) } : {}) };
      r.agents.push(compact({ logicalId: res.logicalId, agent, toolRefs, mcpServerRef: refId(p.mcpServer), autessaDbTableRef: refId(p.table) }));
    } else if (res0.kind === 'Manager') {
      const res = res0 as Manager;
      // The deploy reads the name and the agents from `manager`; a top-level name is ignored.
      r.managers.push({ logicalId: res.logicalId, manager: res.settings(), agentRefs: refIds(res.props.agents)! });
    } else if (res0.kind === 'ScheduledEvent') {
      const res = res0 as ScheduledEvent;
      r.scheduledEvents.push({ logicalId: res.logicalId, config: res.props.config, targetRef: refId(res.props.target)! });
    } else if (res0.kind === 'Webhook') {
      const res = res0 as Webhook;
      r.webhooks.push({ logicalId: res.logicalId, config: res.props.config ?? {}, targetRef: refId(res.props.target)! });
    } else if (res0.kind === 'McpServer') {
      const res = res0 as McpServer;
      const p = res.props;
      r.mcpServers.push(compact({ logicalId: res.logicalId, name: p.name ?? res.logicalId, description: p.description, mcpServerUrl: p.url, authType: p.authType, transportType: p.transportType, authSecretRef: refId(p.authSecret) }));
    } else if (res0.kind === 'ExternalConnector') {
      const { connectorName, connectorType } = (res0 as ExternalConnector).props;
      r.externalConnectors.push(compact({ logicalId: res0.logicalId, connectorName, connectorType }));
    } else if (res0.kind === 'App') {
      const res = res0 as App;
      const p = res.props;
      const appDir = resolve(projectDir, p.dir);
      if (!existsSync(appDir)) throw new Error(`App ${res.logicalId}: folder not found: ${p.dir}`);
      const out = buildApp(appDir, { ...(p.outDir ? { outDir: p.outDir } : {}), ...(opts.skipBuild ? { skipBuild: true } : {}), ...(opts.log ? { log: opts.log } : {}) });
      const appFiles = appFilesOf(files, res.logicalId, out, !p.outDir);
      const entry = p.entry ?? DEFAULT_APP_ENTRY;
      if (!appFiles.some((f) => f.path === entry)) {
        throw new Error(`App ${res.logicalId}: entry "${entry}" is not in the app's files (${relative(projectDir, out) || '.'}).`);
      }
      apps.push(
        compact({
          logicalId: res.logicalId,
          name: p.name ?? res.logicalId,
          description: p.description ?? (p.definition?.['description'] as string | undefined),
          files: appFiles,
          publish: p.publish ?? true,
          deleteMissingFiles: p.deleteMissingFiles,
          entry: entry === DEFAULT_APP_ENTRY ? undefined : entry,
          customDomain: p.customDomain,
          auth: p.auth,
          grants: p.grants ? appGrantsManifest(p.grants) : undefined,
          capabilities: p.capabilities ? [...p.capabilities] : undefined,
        }),
      );
    } else if (res0.kind === 'AppKey') {
      const k = res0 as AppKey;
      r.appKeys.push(compact({
        logicalId: k.logicalId, name: k.props.name, secretName: k.props.secretName, allowedHosts: k.props.allowedHosts, boundTools: refIds(k.props.boundTools),
        scopes: k.props.scopes.map((s) => compact({ ref: refId(s.ref), operations: s.operations })),
        rateLimitPerMinute: k.props.rateLimitPerMinute, rateLimitPerDay: k.props.rateLimitPerDay, rotation: k.props.rotation,
      }));
    } else if (res0.kind === 'WorkQueue') {
      const q = res0 as WorkQueue;
      r.workQueues.push(compact({ logicalId: q.logicalId, ...q.props, name: q.props.name ?? q.logicalId }));
    } else if (res0.kind === 'UpgradeStep') {
      const { tool, ...rest } = (res0 as UpgradeStep).props;
      r.upgradeSteps.push(compact({ logicalId: res0.logicalId, tool: refId(tool), ...rest }));
    } else if (res0.kind === 'LiveCount') {
      const { table, columns } = (res0 as LiveCount).props;
      r.liveCounts.push(compact({ logicalId: res0.logicalId, table: refId(table), columns }));
    } else if (res0.kind === 'ChangeLog') {
      const { table, columns } = (res0 as ChangeLog).props;
      r.changeLogs.push(compact({ logicalId: res0.logicalId, table: refId(table), columns }));
    } else if (res0.kind === 'Archive') {
      const { source, analyticsTable, ...rest } = (res0 as Archive).props;
      const from = source as { table?: Ref; changeLog?: Ref };
      r.archives.push(compact({
        logicalId: res0.logicalId,
        source: from.table !== undefined ? { table: refId(from.table) } : { changeLog: refId(from.changeLog) },
        analyticsTable: refId(analyticsTable),
        ...rest,
      }));
    } else if (res0.kind === 'BucketFeed') {
      const { queue, tool, fileTools, connectionTools, ...rest } = (res0 as BucketFeed).props;
      r.bucketFeeds.push(compact({
        logicalId: res0.logicalId, queue: refId(queue), tool: refId(tool), fileTools: refIds(fileTools), connectionTools: refIds(connectionTools), ...rest,
      }));
    } else if (res0.kind === 'Check') {
      const { queue, tool, ...rest } = (res0 as Check).props;
      r.checks.push(compact({ logicalId: res0.logicalId, queue: refId(queue), tool: refId(tool), ...rest }));
    } else if (res0.kind === 'UploadTable') {
      const { table, queue, tool, uploadKeys, ...rest } = (res0 as UploadTable).props;
      r.uploadTables.push(compact({
        logicalId: res0.logicalId, table: refId(table), queue: refId(queue), tool: refId(tool), ...rest,
        uploadKeys: uploadKeys ? { managedBy: refId(uploadKeys.managedBy)!, actsAs: refId(uploadKeys.actsAs)! } : undefined,
      }));
    } else if (res0.kind === 'NotifyTarget') {
      const { description, senderTools, adminTools } = (res0 as NotifyTarget).props;
      r.notifyTargets.push(compact({ logicalId: res0.logicalId, description, senderTools: refIds(senderTools), adminTools: refIds(adminTools) }));
    } else if (res0.kind === 'Metric') {
      const m = res0 as Metric;
      r.metrics.push(compact({ logicalId: m.logicalId, ...m.props, name: m.props.name, dimensions: m.props.dimensions?.length ? m.props.dimensions : undefined }));
    } else if (res0.kind === 'Alarm') {
      const { metric, ...rest } = (res0 as Alarm).props;
      r.alarms.push(compact({ logicalId: res0.logicalId, metric: typeof metric === 'string' ? metric : metric.name, ...rest }));
    } else if (res0.kind === 'Content') {
      const c = res0 as Content;
      const p = c.props;
      const f = p.source ? files.add(resolve(projectDir, p.source), p.source) : undefined;
      r.content.push(compact({
        logicalId: c.logicalId, table: refId(p.table), key: p.key, policy: p.policy, columns: p.columns,
        source: f ? { path: f.path, hash: f.hash } : undefined, rows: p.rows as unknown as Json[] | undefined,
        whenAddedLater: p.whenAddedLater as Json | undefined,
      }));
    } else if (res0.kind === 'PhoneNumber') {
      r.phoneNumbers.push(phoneNumberEntry(res0 as PhoneNumber));
    } else if (res0.kind === 'FirewallPolicy') {
      // Written per agent that uses it (firewallPolicies[].setting).
    } else if (res0.kind === 'SecretRef') {
      const res = res0 as SecretRef;
      r.secretRefs.push(compact({ logicalId: res.logicalId, name: res.props.name, description: res.props.description }));
    } else if (res0.kind === 'Role') {
      permissions.roles.push((res0 as Role).toManifest());
    } else if (res0.kind === 'Team') {
      permissions.teams.push((res0 as Team).toManifest() as unknown as Json);
    } else if (res0.kind === 'Grant') {
      permissions.grants.push((res0 as Grant).toManifest());
    } else if (res0.kind === 'ApiKeyScope') {
      permissions.apiKeyScopes.push((res0 as ApiKeyScope).toManifest());
    }
  }
  for (const res0 of project.resources) {
    if (res0.kind === 'FirewallPolicy' && !policiesUsed.has(res0.logicalId)) {
      warn(`FirewallPolicy ${res0.logicalId} is not used by any agent, so it is not deployed. Set it as an agent's firewallPolicy.`);
    }
  }

  const resources = Object.fromEntries(Object.entries(r).filter(([, v]) => v.length > 0));
  const { list, refs } = manifestFiles(files);
  const variables = Object.fromEntries(project.variables.map((v) => [v.name, v.toManifest()]));
  const manifest = compact({
    schemaVersion: 2,
    project: project.name,
    metadata: compact({ name: project.name, description: project.description, tags: project.tags }),
    resources: Object.keys(resources).length ? resources : undefined,
    resourceDependencies: Object.keys(deps).length ? deps : undefined,
    apps: apps.length ? apps : undefined,
    permissions: Object.values(permissions).some((v) => v.length) ? Object.fromEntries(Object.entries(permissions).filter(([, v]) => v.length)) : undefined,
    firewallPolicies: firewallPolicies.length ? firewallPolicies : undefined,
    variables: Object.keys(variables).length ? variables : undefined,
    files: refs.length ? refs : undefined,
  }) as unknown as ManifestV2;
  checkRolePermissions(manifest, warn);
  checkTeams(manifest);
  checkGrants(manifest);
  checkAppCapabilities(manifest);
  checkReferences(manifest, list);
  checkProjectMetrics(manifest);
  checkUploadKeyRoles(manifest);
  return { manifest: normalizePlaceholders(manifest), files: list, warnings };
}

const APP_KEYS = new Set(['logicalId', 'name', 'description', 'files', 'publish', 'deleteMissingFiles', 'entry', 'customDomain', 'auth', 'grants', 'capabilities']);
const LEGACY_KINDS = ['triggers'];
const SECRET_REF_KEYS = new Set(['logicalId', 'name', 'description']);

/**
 * Converts a manifest-shaped YAML config (the format `pull` writes) into a full manifest:
 * hashes tool sources (`source: tools/x.as` or `{path}`) and builds app folders (`apps[].dir`).
 */
export function yamlToManifest(doc: Record<string, unknown>, projectDir: string, opts: BuildOptions = {}): { manifest: ManifestV2; files: BuildFile[]; warnings: string[] } {
  const files = new FileCollector(projectDir);
  const warnings: string[] = [];
  const warn = (w: string): void => {
    warnings.push(w);
    opts.log?.(`  warning: ${w}`);
  };
  const resources = structuredClone((doc['resources'] ?? {}) as Record<string, Json[]>);
  const apps = structuredClone((doc['apps'] ?? []) as Json[]);
  if (Array.isArray(resources['customApps'])) {
    if (resources['customApps'].length) warn('resources.customApps is now the top-level "apps" list; moved.');
    apps.push(...resources['customApps']);
    delete resources['customApps'];
  }
  for (const k of LEGACY_KINDS) {
    if (k in resources) {
      if ((resources[k] ?? []).length) warn(`resources.${k} is not deployed by the deploy API; left out.`);
      delete resources[k];
    }
  }
  for (const s of resources['secretRefs'] ?? []) {
    for (const k of Object.keys(s)) {
      if (!SECRET_REF_KEYS.has(k)) {
        throw new Error(`resources.secretRefs ${String(s['logicalId'] ?? '')}: "${k}" is not allowed. A SecretRef is a name only; keep secret values in Autessa Secrets.`);
      }
    }
  }
  for (const t of [...(resources['tools'] ?? []), ...(resources['types'] ?? []), ...(resources['content'] ?? [])]) {
    const src = t['source'];
    const path = typeof src === 'string' ? src : src && typeof src === 'object' ? ((src as Json)['path'] as string | undefined) : undefined;
    if (path) {
      const f = files.add(resolve(projectDir, path), path);
      t['source'] = { path: f.path, hash: f.hash };
      // A sourceHash from a pulled autessa.yaml is stale once the file is hashed again: source.hash is the one sent.
      delete t['sourceHash'];
    }
    // With no source file, a sourceHash names a file the platform already has, and the deploy reads it: it is kept.
  }
  const outApps: Json[] = [];
  for (const a0 of apps) {
    const a: Json = { ...a0 };
    const logicalId = a['logicalId'] as string | undefined;
    if (!logicalId) throw new Error('Every app in autessa.yaml needs a logicalId.');
    const dir = a['dir'] as string | undefined;
    if (dir) {
      const appDir = resolve(projectDir, dir);
      const outDir = a['outDir'] as string | undefined;
      const out = buildApp(appDir, { ...(outDir ? { outDir } : {}), ...(opts.skipBuild ? { skipBuild: true } : {}), ...(opts.log ? { log: opts.log } : {}) });
      a['files'] = appFilesOf(files, logicalId, out, !outDir);
    }
    a['name'] = a['name'] ?? logicalId;
    if (a['publish'] === undefined) a['publish'] = true;
    outApps.push(Object.fromEntries(Object.entries(a).filter(([k]) => APP_KEYS.has(k))));
  }
  let variables = doc['variables'] as unknown;
  if (Array.isArray(variables)) {
    variables = Object.fromEntries(
      (variables as Json[]).map((v) => [
        v['name'] as string,
        compact({
          description: v['description'] as string | undefined,
          required: v['required'] as boolean | undefined,
          defaultValue: v['default'] !== undefined ? String(v['default']) : (v['defaultValue'] as string | undefined),
        }),
      ]),
    );
  }
  const { list, refs } = manifestFiles(files);
  const name = (doc['name'] as string | undefined) ?? (doc['project'] as string | undefined) ?? (doc['metadata'] as { name?: string } | undefined)?.name;
  const manifest = compact({
    schemaVersion: 2,
    project: name,
    metadata: compact({ ...((doc['metadata'] as object) ?? {}), name, description: doc['description'] as string | undefined }),
    resources: Object.keys(resources).length ? resources : undefined,
    resourceDependencies: doc['resourceDependencies'],
    apps: outApps.length ? outApps : undefined,
    permissions: doc['permissions'],
    firewallPolicies: doc['firewallPolicies'],
    variables,
    files: refs.length ? refs : undefined,
  }) as unknown as ManifestV2;
  // logicalIds are unique across resources, apps and roles.
  const seen = new Set<string>();
  const check = (id: unknown, where: string): void => {
    if (typeof id !== 'string' || !id) throw new Error(`Every entry in ${where} in autessa.yaml needs a logicalId.`);
    if (seen.has(id)) throw new Error(`Duplicate logicalId "${id}" in autessa.yaml.`);
    seen.add(id);
  };
  for (const [kind, list2] of Object.entries(resources)) for (const item of list2 ?? []) check(item['logicalId'], `resources.${kind}`);
  for (const a of outApps) check(a['logicalId'], 'apps');
  for (const role of (doc['permissions'] as { roles?: Json[] } | undefined)?.roles ?? []) check(role['logicalId'], 'permissions.roles');
  for (const team of (doc['permissions'] as { teams?: Json[] } | undefined)?.teams ?? []) check(team['logicalId'], 'permissions.teams');
  checkRolePermissions(manifest, warn);
  checkTeams(manifest);
  checkGrants(manifest);
  checkAppCapabilities(manifest);
  checkReferences(manifest, list);
  checkProjectMetrics(manifest);
  checkUploadKeyRoles(manifest);
  return { manifest: normalizePlaceholders(manifest), files: list, warnings };
}

/** Writes `.autessa/manifest.json` and `.autessa/files/<hash>` for inspection and upload. */
export function writeBuildOutput(projectDir: string, manifest: ManifestV2, files: BuildFile[], outDir?: string): string {
  const out = outDir ?? join(projectDir, '.autessa');
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'files'), { recursive: true });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const f of files) {
    const target = join(out, 'files', f.hash.replace(':', '-'));
    if (!existsSync(target)) writeFileSync(target, readFileSync(f.absPath));
  }
  return out;
}
