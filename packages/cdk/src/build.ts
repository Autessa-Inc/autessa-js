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
  PhoneNumber,
  Project,
} from './constructs';
import {
  refId,
  _refIds as refIds,
  appGrantsManifest,
} from './constructs';
import type {
  Role,
  ScheduledEvent,
  SecretRef,
  Table,
  Tool,
  Trigger,
  Type,
  Webhook,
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
const NO_DEPENDENCY_ENTRY = new Set(['Trigger', 'Grant', 'Role', 'RowLevelSecurity', 'ApiKeyScope', 'AppKey']);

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
const RESOURCE_KINDS = ['secretRefs', 'tables', 'types', 'tools', 'agents', 'managers', 'scheduledEvents', 'webhooks', 'mcpServers', 'externalConnectors', 'phoneNumbers', 'appKeys'] as const;
type ResourceLists = Record<(typeof RESOURCE_KINDS)[number], Json[]>;

const TRIGGER_EVENTS: Record<string, string> = { ROW_INSERTED: 'INSERT', ROW_UPDATED: 'UPDATE', ROW_DELETED: 'DELETE', ROW_CHANGED: 'ANY' };

function columnValue(type: string, v: unknown): Json {
  if (v === null || v === undefined) return { columnType: type };
  if (type === 'INTEGER') return { columnType: type, integerValue: Number(v) };
  if (type === 'FLOAT') return { columnType: type, floatValue: Number(v) };
  if (type === 'BOOLEAN') return { columnType: type, booleanValue: v === true || v === 'true' };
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
        defaultValue: c.default !== undefined ? columnValue(c.type, c.default) : undefined,
        indexed: c.indexed,
        masked: c.masked,
        sensitive: c.sensitive,
        allowedValues: c.options,
        vectorizeField: vectorize.has(c.name) ? true : undefined,
      }),
    ),
    indexes: p.indexes,
    tags: p.tags,
    appendOnly: p.appendOnly,
    dbTriggers: triggers.length ? triggers : undefined,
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
    condition: p.condition ?? { event: TRIGGER_EVENTS[p.type.toUpperCase()] ?? p.type.toUpperCase() },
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
const REFERABLE_KINDS = ['tables', 'tools', 'agents', 'managers', 'scheduledEvents', 'webhooks', 'mcpServers', 'externalConnectors'];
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
      if (!known.has(name)) problems.push(`${where} names {{ref:${name}}}, which is not a project table, tool, agent, manager, schedule, webhook, MCP server or app.`);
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

/** Refuses a role's permission strings here, the way the deploy API would, so it isn't a 400 at deploy. */
function checkRolePermissions(manifest: ManifestV2): void {
  const m = manifest as unknown as { resources?: { tables?: Json[] }; permissions?: { roles?: Json[] } };
  const tables = new Map((m.resources?.tables ?? []).map((t) => [squash(String(t['logicalId'])), t]));
  for (const role of m.permissions?.roles ?? []) {
    const policies = new Set(((role['tablePolicies'] as Json[] | undefined) ?? []).map((p) => p['table']));
    for (const raw of (role['permissions'] as string[] | undefined) ?? []) {
      const permission = String(raw).trim().toUpperCase();
      const suffix = permission.endsWith('_WRITE') ? '_WRITE' : permission.endsWith('_READ') ? '_READ' : undefined;
      const table = suffix ? permission.slice(0, -suffix.length) : '';
      if (!suffix || (table !== ALL_TABLES && !tables.has(squash(table)))) {
        throw new Error(`Role ${role['logicalId']}: permission "${raw}" must be <table>_READ or <table>_WRITE, where <table> is a table in this project, or TABLE for all of them.`);
      }
      if (suffix === '_WRITE') continue;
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
  const permissions = { roles: [] as Json[], grants: [] as Json[], rowLevelSecurity: [] as Json[], apiKeyScopes: [] as Json[] };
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
        connectorRefs: p.connectors,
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
      const settings = res.settings();
      const agent = toolRefs?.length ? { ...(settings ?? {}), tools: toolRefs.map((toolId) => ({ toolId })) } : settings;
      r.agents.push(compact({ logicalId: res.logicalId, name: p.name ?? res.logicalId, agent, toolRefs, mcpServerRef: refId(p.mcpServer), autessaDbTableRef: refId(p.table) }));
    } else if (res0.kind === 'Manager') {
      const res = res0 as Manager;
      r.managers.push(compact({ logicalId: res.logicalId, name: res.props.name ?? res.logicalId, manager: res.props.manager, agentRefs: refIds(res.props.agents) }));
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
          description: p.definition?.['description'] as string | undefined,
          files: appFiles,
          publish: true,
          entry: entry === DEFAULT_APP_ENTRY ? undefined : entry,
          customDomain: p.customDomain,
          auth: p.auth,
          grants: p.grants ? appGrantsManifest(p.grants) : undefined,
        }),
      );
    } else if (res0.kind === 'AppKey') {
      const k = res0 as AppKey;
      r.appKeys.push(compact({
        logicalId: k.logicalId, name: k.props.name, secretName: k.props.secretName, allowedHosts: k.props.allowedHosts, boundTools: refIds(k.props.boundTools),
        scopes: k.props.scopes.map((s) => compact({ ref: refId(s.ref), operations: s.operations })),
        rateLimitPerMinute: k.props.rateLimitPerMinute, rateLimitPerDay: k.props.rateLimitPerDay, rotation: k.props.rotation,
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
  checkRolePermissions(manifest);
  checkReferences(manifest, list);
  return { manifest: normalizePlaceholders(manifest), files: list, warnings };
}

const APP_KEYS = new Set(['logicalId', 'name', 'description', 'files', 'publish', 'deleteMissingFiles', 'entry', 'customDomain', 'auth', 'grants']);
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
  for (const t of [...(resources['tools'] ?? []), ...(resources['types'] ?? [])]) {
    const src = t['source'];
    const path = typeof src === 'string' ? src : src && typeof src === 'object' ? ((src as Json)['path'] as string | undefined) : undefined;
    if (path) {
      const f = files.add(resolve(projectDir, path), path);
      t['source'] = { path: f.path, hash: f.hash };
    }
    delete t['sourceHash'];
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
  checkRolePermissions(manifest);
  checkReferences(manifest, list);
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
