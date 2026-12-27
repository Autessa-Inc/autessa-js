/**
 * `test --before-deploy`: the checks a deploy would fail on, run offline against the built
 * manifest, so a bad project is caught before anything reaches a tenant.
 */
import { normalizePredicate, type Json } from './db';
import { wrapScript } from './prelude';
import { findUnknownSdkUses } from './sdk-names';

/**
 * The deploy server's default limit on a project's resources (every resources.* entry: tables, tools, agents,
 * schedules, webhooks, connectors, types, secret references, phone numbers...). Checked here only to fail early;
 * the server is the authority and its operator can set a different limit.
 */
export const MAX_RESOURCES = 1500;
/** A company's own limit can differ: `limits.maxTools` on the stage says so, or pass `--max-tools`. The server enforces the real one. */
export const DEFAULT_MAX_TOOLS = 200;

export interface Finding {
  code: string;
  message: string;
}

export interface CheckInput {
  manifest: Json;
  /** Source text by hash, for tools and types. */
  sources: Record<string, string>;
  /** Text of each app file by hash, where readable. */
  appText?: Record<string, string>;
  /** Names in `.env.test`, or null when there is no such file. */
  localSecrets: string[] | null;
  /** The stage's variable values, when a stage is chosen. */
  variables?: Record<string, unknown> | null;
  maxTools?: number;
  /** Parses a script. Returns '' or the error text. */
  parse(source: string): string;
}

export interface CheckResult {
  errors: Finding[];
  warnings: Finding[];
  /** What would be deployed, by kind. */
  counts: Record<string, number>;
}

const LOGICAL_ID = /^[A-Za-z][A-Za-z0-9_.-]{0,99}$/;
const TABLE_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const REF = /\{\{\s*ref:([A-Za-z][A-Za-z0-9_.-]*)\s*\}\}/g;
const SECRET = /\{\{\s*secret:([A-Za-z][A-Za-z0-9_.-]{0,99})\s*\}\}/g;
const VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const SECRET_CALL = /\bsecrets\.(?:ref|verifyHmacSha256|verifyHmac|hmac|signJwtHs256)\(\s*(['"])([^'"]+)\1/g;
const LITERAL_TOOL = /\btools\.invokeById\(\s*(['"])(?!\{\{)([^'"]+)\1/g;
const METRIC_CALL = /\bmetrics\.(?:count|gauge)\(\s*(['"])([A-Za-z][A-Za-z0-9_]*)\1/g;
/** Columns every table has, which an index may name. */
const BUILT_IN_COLUMNS = ['id', 'created_at', 'updated_at'];
const LEVELS = ['VIEW', 'READ', 'USE', 'WRITE', 'EDIT', 'PUBLISH', 'ADMIN', 'REVEAL'];
const TEXT_TYPES = ['SHORT_TEXT', 'LONG_TEXT', 'ULTRA_LONG_TEXT'];
/** Fields that name another resource by its logicalId. */
const REFERENCE_FIELDS: Record<string, string[]> = {
  tableId: ['tables'],
  toolId: ['tools'],
  agentId: ['agents'],
  managerId: ['managers'],
  agentRef: ['agents'],
  verifierToolId: ['tools'],
  targetRef: ['tools', 'agents', 'managers'],
  autessaDbTableRef: ['tables'],
  mcpServerRef: ['mcpServers'],
};
/**
 * A call of the global `name`: bare (`require(...)`) or through the global object (`globalThis.require(...)`,
 * `globalThis['require'](...)`). A method of some other object (`x.require(...)`, `x?.require(...)`,
 * `x['require'](...)`) is that object's own, so it isn't the missing global.
 */
function globalCall(name: string): RegExp {
  return new RegExp(`(?<![\\w$.])${name}\\s*\\(|\\bglobalThis\\s*(?:\\?\\.|\\.)\\s*${name}\\s*\\(|\\bglobalThis\\s*\\[\\s*(['"\`])${name}\\1\\s*\\]\\s*\\(`);
}
const BROWSER_APIS: Array<[RegExp, string]> = [
  [globalCall('fetch'), 'fetch'], [globalCall('setTimeout'), 'setTimeout'], [globalCall('setInterval'), 'setInterval'], [globalCall('require'), 'require'], [/(?<![\w$.])process\.env\b/, 'process'],
];

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"])\/\/.*$/gm, '$1');
}

function matchAll(re: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  const r = new RegExp(re.source, re.flags);
  for (let m = r.exec(text); m; m = r.exec(text)) out.push(m);
  return out;
}

export function checkManifest(input: CheckInput): CheckResult {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const error = (code: string, message: string): void => void errors.push({ code, message });
  const warn = (code: string, message: string): void => void warnings.push({ code, message });
  const m = input.manifest;
  const res: Json = m.resources ?? {};
  const kindOf = new Map<string, string>();
  const counts: Record<string, number> = {};

  if (m.schemaVersion !== 2) error('SCHEMA_VERSION', `The manifest is schemaVersion ${String(m.schemaVersion)}; the deploy API needs 2.`);
  let total = 0;
  const register = (id: unknown, kind: string): void => {
    if (typeof id !== 'string' || !LOGICAL_ID.test(id)) {
      error('BAD_LOGICAL_ID', `${kind}: "${String(id)}" isn't a valid logicalId. Start with a letter; use letters, numbers, ".", "_" and "-".`);
      return;
    }
    if (kindOf.has(id)) error('DUPLICATE_LOGICAL_ID', `logicalId "${id}" is used more than once.`);
    kindOf.set(id, kind);
  };
  for (const kind of Object.keys(res)) {
    for (const r of res[kind] ?? []) {
      register(r.logicalId, kind);
      total++;
    }
    counts[kind] = (res[kind] ?? []).length;
  }
  for (const a of m.apps ?? []) register(a.logicalId, 'apps');
  if ((m.apps ?? []).length) counts['apps'] = m.apps.length;
  for (const r of m.permissions?.roles ?? []) register(r.logicalId, 'roles');
  for (const t of m.permissions?.teams ?? []) register(t.logicalId, 'teams');
  if (total > MAX_RESOURCES) error('TOO_MANY_RESOURCES', `A project can have at most ${MAX_RESOURCES} resources; this one has ${total}. Combine some, or split the project into two.`);

  const maxTools = input.maxTools ?? DEFAULT_MAX_TOOLS;
  const toolCount = (res.tools ?? []).length;
  if (toolCount > maxTools) error('TOOL_LIMIT', `This project has ${toolCount} tools, and the limit is ${maxTools}. Use fewer tools, or ask Autessa to raise your company's limit. If it is already higher, set limits.maxTools on the stage.`);
  else if (toolCount >= maxTools * 0.9) warn('TOOL_LIMIT', `This project has ${toolCount} tools, close to the limit of ${maxTools}. Tools already in the tenant count too.`);

  // Tables
  const columnsOf = new Map<string, Json[]>();
  for (const t of res.tables ?? []) {
    const id = String(t.logicalId);
    const schema = t.schema ?? {};
    const columns: Json[] = schema.columnDefinitions ?? t.columns ?? [];
    columnsOf.set(id, columns);
    const nameOf = (c: Json): string => String(c.columnName ?? c.name);
    if (schema.tableName && !TABLE_NAME.test(String(schema.tableName))) error('BAD_TABLE_NAME', `Table "${id}": the name "${schema.tableName}" must start with a letter and use only letters, numbers and underscores.`);
    if (Array.isArray(t.seedData) && t.seedData.length) error('SEED_DATA', `Table "${id}": seedData isn't loaded by a deploy, so these rows would never appear. Remove it, and load the rows with a tool.`);
    for (const index of schema.indexes ?? []) {
      const list: string[] = index.columns ?? [];
      const missing = list.find((name) => !BUILT_IN_COLUMNS.includes(name) && !columns.some((c) => nameOf(c) === name));
      if (!list.length) error('BAD_INDEX', `Table "${id}": an index must name at least one column.`);
      else if (new Set(list).size !== list.length) error('BAD_INDEX', `Table "${id}": the index on "${list.join(', ')}" names a column twice.`);
      else if (missing !== undefined) error('BAD_INDEX', `Table "${id}": the index names "${missing}", which is not one of its columns.`);
    }
    for (const trigger of schema.dbTriggers ?? []) {
      const toolId = trigger.invokeToolActionConfig?.toolExecutionRequest?.toolId;
      if (toolId !== undefined && kindOf.get(String(toolId)) !== 'tools') error('BAD_REFERENCE', `Table "${id}": trigger "${String(trigger.triggerName)}" runs "${String(toolId)}", which is not a project tool.`);
    }
  }

  const secretNames = new Set<string>((res.secretRefs ?? []).map((s: Json) => String(s.name)));
  /** A deploy makes these Secrets from resources.appKeys, so nobody supplies a value. */
  const sealedByDeploy = new Set<string>((res.appKeys ?? []).map((k: Json) => String(k.secretName)));
  const secretIds = new Set<string>([...(res.secretRefs ?? []), ...(res.appKeys ?? [])].map((s: Json) => String(s.logicalId)));
  const checkRefs = (where: string, text: string): void => {
    for (const r of matchAll(REF, text)) {
      if (!kindOf.has(r[1]!)) error('BAD_REFERENCE', `${where} names {{ref:${r[1]}}}, which is not in the project.`);
    }
    for (const s of matchAll(SECRET, text)) {
      if (!secretIds.has(s[1]!)) error('MISSING_SECRET', `${where} names {{secret:${s[1]}}}, which is not a SecretRef in the project.`);
    }
  };
  const walkRefs = (where: string, v: Json): void => {
    if (Array.isArray(v)) v.forEach((x) => walkRefs(where, x));
    else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        const kinds = REFERENCE_FIELDS[k];
        const x = v[k];
        if (kinds && typeof x === 'string' && x !== '' && !x.includes('{{') && !x.includes('@@{') && !kinds.includes(kindOf.get(x) ?? '')) {
          error(k.startsWith('table') || k.endsWith('TableRef') ? 'UNDECLARED_TABLE' : 'BAD_REFERENCE', `${where}: ${k} "${x}" is not a ${kinds.join(' or ').replace(/s\b/g, '')} in the project.`);
        }
        walkRefs(where, x);
      }
    }
  };

  // Tools
  const usedSecrets = new Set<string>();
  /** What scripts may call metrics.count and metrics.gauge with: the project's declared metric names. */
  const metricNames = new Set<string>((res.metrics ?? []).map((x: Json) => String(x.name ?? x.logicalId)));
  for (const t of res.tools ?? []) {
    const id = String(t.logicalId);
    const where = `Tool "${id}"`;
    const config = t.tool?.toolConfig;
    checkRefs(where, JSON.stringify(t));
    walkRefs(where, config?.config ?? {});
    const gate = t.tool?.authGate;
    if (gate) {
      walkRefs(where, gate);
      if (gate.enabled !== false && (gate.methods ?? []).includes('APP_RECORD') && (!gate.verifierToolId || !(gate.verifyFields ?? []).length)) {
        error('BAD_GATE', `${where}: an APP_RECORD gate needs verifierToolId and verifyFields.`);
      }
    }
    const hash = t.source?.hash as string | undefined;
    const inline = typeof config?.config?.script === 'string' ? (config.config.script as string) : undefined;
    if (hash === undefined && inline === undefined && !config?.toolType) {
      error('EMPTY_TOOL', `${where} has no source and no tool type, so there is nothing to run.`);
      continue;
    }
    const source = hash !== undefined ? input.sources[hash] : inline;
    if (hash !== undefined && source === undefined) {
      error('MISSING_SOURCE', `${where}: its source file ${String(t.source?.path)} is missing.`);
      continue;
    }
    if (source === undefined) continue;
    checkRefs(where, source);
    const parsed = input.parse(wrapScript(source.replace(REF, 'ref').replace(SECRET, 'secret')));
    if (parsed) error('SCRIPT_SYNTAX', `${where}: ${parsed}`);
    const code = stripComments(source);
    if (/\btools\.invoke\s*\(/.test(code)) error('UNKNOWN_HELPER', `${where} calls tools.invoke, which AutessaScript doesn't have. Use tools.invokeById("{{ref:<tool>}}", ...).`);
    for (const [re, name] of BROWSER_APIS) if (re.test(code)) error('SANDBOX', `${where} uses ${name}, which doesn't exist in AutessaScript, so it fails with a ReferenceError. HTTP goes through api.*.`);
    if (/^\s*await\s/m.test(code)) error('SANDBOX', `${where} uses top-level await. Scripts are synchronous.`);
    // The runtime's autessa tree has only its methods; a call to any other name fails with "Cannot read property ... of undefined".
    const seen = new Set<string>();
    for (const u of findUnknownSdkUses(source)) {
      if (seen.has(u.path)) continue;
      seen.add(u.path);
      // The line is in the file that is deployed (a build may put shared code before the tool's own).
      error('UNKNOWN_SDK_METHOD', `${where} (${hash !== undefined && t.source?.path ? `${String(t.source.path)}, ` : ''}line ${u.line}): ${u.message}`);
    }
    for (const s of matchAll(SECRET_CALL, code)) {
      usedSecrets.add(s[2]!);
      if (!s[2]!.includes('{{') && !secretNames.has(s[2]!) && !sealedByDeploy.has(s[2]!)) error('MISSING_SECRET', `${where} uses secret "${s[2]}", which no SecretRef in the project names.`);
    }
    for (const name of new Set(matchAll(METRIC_CALL, code).map((x) => x[2]!))) {
      if (!metricNames.has(name)) warn('UNDECLARED_METRIC', `${where} sends metric "${name}", which the project doesn't declare, so it isn't kept. Add a Metric named "${name}".`);
    }
    for (const l of matchAll(LITERAL_TOOL, code)) warn('HARD_CODED_ID', `${where} hard-codes tool id "${l[2]}". Ids differ per tenant; use {{ref:<tool>}}.`);
    // A library may set the response for it, so a call to a shared helper counts; only defining `main` doesn't run anything.
    if (!/\bresponse\.setResponse\s*\(/.test(source) && !/\bmain\s*\(/.test(code.replace(/function\s+main\s*\(/g, ''))) warn('NO_RESPONSE', `${where} never calls response.setResponse, so it returns nothing.`);
  }

  for (const kind of ['agents', 'managers', 'scheduledEvents', 'webhooks']) {
    for (const r of res[kind] ?? []) {
      const where = `${kind} "${String(r.logicalId)}"`;
      checkRefs(where, JSON.stringify(r));
      walkRefs(where, kind === 'agents' || kind === 'managers' ? { autessaDbTableRef: r.autessaDbTableRef, mcpServerRef: r.mcpServerRef, targetRef: r.targetRef } : { targetRef: r.targetRef });
      for (const list of [r.toolRefs ?? [], r.agentRefs ?? []]) {
        for (const ref of list as string[]) if (!kindOf.has(ref)) error('BAD_REFERENCE', `${where} names "${ref}", which is not in the project.`);
      }
    }
  }
  const toolsById = new Map<string, Json>((res.tools ?? []).map((t: Json) => [String(t.logicalId), t]));
  for (const a of res.agents ?? []) {
    const where = `Agent "${String(a.logicalId)}"`;
    const s: Json = a.agent ?? {};
    // The SDKs write agentInstructions; the deploy also takes agent.instructions and stores it as agentInstructions.
    if (!String(s.agentInstructions ?? s.instructions ?? '').trim()) warn('NO_INSTRUCTIONS', `${where} has no instructions, so it runs without instructions of its own.`);
    if (s.maxIterations !== undefined && !(Number.isInteger(s.maxIterations) && s.maxIterations > 0)) error('BAD_AGENT', `${where}: maxIterations must be a whole number above 0, not ${JSON.stringify(s.maxIterations)}.`);
    for (const ref of (a.toolRefs ?? []) as string[]) {
      const t = toolsById.get(ref);
      if (t && !String(t.tool?.description ?? '').trim()) warn('TOOL_NO_DESCRIPTION', `Tool "${ref}" has no description, so ${where} can't tell when to use it.`);
    }
    const table = a.autessaDbTableRef as string | undefined;
    const columns = table ? columnsOf.get(table) : undefined;
    if (columns && !columns.some((c) => TEXT_TYPES.includes(String(c.columnType ?? c.type)))) {
      error('NO_SEARCH_COLUMN', `Agent "${String(a.logicalId)}" searches table "${table}", which has no text column to search.`);
    }
  }

  // App keys
  for (const k of res.appKeys ?? []) {
    const where = `App key "${String(k.logicalId)}"`;
    if (Object.keys(k).some((f) => ['value', 'key', 'secret'].includes(f))) error('BAD_APP_KEY', `${where}: key values never go in the manifest. Deploy makes the key.`);
    if (secretNames.has(String(k.secretName))) error('BAD_APP_KEY', `${where}: the deploy makes the Secret "${String(k.secretName)}", so it can't also be a SecretRef.`);
    for (const tool of k.boundTools ?? []) if (kindOf.get(String(tool)) !== 'tools') error('BAD_REFERENCE', `${where}: boundTools names "${String(tool)}", which is not a project tool.`);
    for (const s of k.scopes ?? []) {
      const kind = kindOf.get(String(s.ref));
      if (!['tables', 'tools', 'agents', 'managers'].includes(kind ?? '')) error('BAD_REFERENCE', `${where}: "${String(s.ref)}" is not a project table, tool, agent or manager.`);
      else if (kind === 'tables' && !(s.operations ?? []).length) error('BAD_APP_KEY', `${where}: table "${String(s.ref)}" needs its operations, like ["READ"].`);
    }
  }

  for (const u of res.upgradeSteps ?? []) {
    if (kindOf.get(String(u.tool)) !== 'tools') error('BAD_REFERENCE', `Upgrade step "${String(u.logicalId)}": "${String(u.tool)}" is not a project tool.`);
  }

  // Live counts, change logs, bucket feeds, checks and upload tables
  const names = (where: string, kind: string, called: string, ids: unknown[]): void => {
    for (const id of ids) if (id !== undefined && kindOf.get(String(id)) !== kind) error('BAD_REFERENCE', `${where}: "${String(id)}" is not a project ${called}.`);
  };
  const hasColumns = (where: string, table: string, used: string[]): void => {
    const known = new Set((columnsOf.get(table) ?? []).map((c) => String(c.columnName ?? c.name)));
    for (const name of used) if (known.size && !known.has(name)) error('BAD_COLUMN', `${where}: column "${name}" is not on table "${table}".`);
  };
  const onePerTable = (entries: Json[], what: string): void => {
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(String(e.table))) error('TWICE', `The table "${String(e.table)}" has two ${what}.`);
      seen.add(String(e.table));
    }
  };
  for (const c of res.liveCounts ?? []) {
    const where = `Live count "${String(c.logicalId)}"`;
    names(where, 'tables', 'table', [c.table]);
    hasColumns(where, String(c.table), (c.columns ?? []).map((x: Json) => String(x.column ?? x)));
  }
  for (const c of res.changeLogs ?? []) {
    const where = `Change log "${String(c.logicalId)}"`;
    names(where, 'tables', 'table', [c.table]);
    hasColumns(where, String(c.table), c.columns ?? []);
  }
  onePerTable(res.changeLogs ?? [], 'change logs');
  const archivedInto = new Set<string>();
  for (const a of res.archives ?? []) {
    const where = `Archive "${String(a.logicalId)}"`;
    if (a.source?.table !== undefined) names(where, 'tables', 'table', [a.source.table]);
    else names(where, 'changeLogs', 'change log', [a.source?.changeLog]);
    names(where, 'tables', 'table', [a.analyticsTable]);
    if (archivedInto.has(String(a.analyticsTable))) error('TWICE', `${where}: another archive copies into "${String(a.analyticsTable)}".`);
    archivedInto.add(String(a.analyticsTable));
  }
  for (const b of res.bucketFeeds ?? []) {
    const where = `Bucket feed "${String(b.logicalId)}"`;
    names(where, 'workQueues', 'work queue', [b.queue]);
    names(where, 'tools', 'tool', [b.tool, ...(b.fileTools ?? []), ...(b.connectionTools ?? [])]);
  }
  for (const c of res.checks ?? []) {
    const where = `Check "${String(c.logicalId)}"`;
    names(where, 'workQueues', 'work queue', [c.queue]);
    names(where, 'tools', 'tool', [c.tool]);
  }
  for (const u of res.uploadTables ?? []) {
    const where = `Upload table "${String(u.logicalId)}"`;
    names(where, 'tables', 'table', [u.table]);
    names(where, 'workQueues', 'work queue', [u.queue]);
    names(where, 'tools', 'tool', [u.tool]);
  }
  onePerTable(res.uploadTables ?? [], 'upload tables');
  for (const u of res.uploadTables ?? []) {
    if (!u.uploadKeys) continue;
    const where = `Upload table "${String(u.logicalId)}": uploadKeys`;
    for (const field of ['managedBy', 'actsAs']) {
      if (kindOf.get(String(u.uploadKeys[field])) !== 'roles') error('BAD_REFERENCE', `${where} ${field} names "${String(u.uploadKeys[field])}", which isn't a project role.`);
    }
  }
  for (const n of res.notifyTargets ?? []) names(`Notify target "${String(n.logicalId)}"`, 'tools', 'tool', [...(n.senderTools ?? []), ...(n.adminTools ?? [])]);

  // Content
  for (const c of res.content ?? []) {
    const where = `Content "${String(c.logicalId)}"`;
    const table = String(c.table);
    if (kindOf.get(table) !== 'tables') {
      error('BAD_REFERENCE', `${where}: "${table}" is not a project table.`);
      continue;
    }
    const types = new Map((columnsOf.get(table) ?? []).map((col) => [String(col.columnName ?? col.name), String(col.columnType ?? col.type)]));
    if (types.get(String(c.key)) !== 'SHORT_TEXT') error('BAD_CONTENT', `${where}: key "${String(c.key)}" must be a SHORT_TEXT column of "${table}".`);
    const laterOk = c.whenAddedLater === undefined || (c.whenAddedLater !== null && typeof c.whenAddedLater === 'object' && !Array.isArray(c.whenAddedLater));
    const laterKeys = laterOk ? Object.keys(c.whenAddedLater ?? {}) : [];
    const shipped = new Set<string>((c.rows ?? []).flatMap((row: Json) => Object.keys(row)));
    const used = new Set<string>([...Object.keys(c.columns ?? {}), ...shipped, ...laterKeys]);
    for (const name of used) if (!types.has(name)) error('BAD_COLUMN', `${where}: column "${name}" is not on table "${table}".`);
    const masked = new Set((columnsOf.get(table) ?? []).filter((col) => col.masked === true).map((col) => String(col.columnName ?? col.name)));
    for (const name of [...shipped, ...laterKeys]) {
      if (masked.has(name)) error('BAD_CONTENT', `${where}: "${name}" is masked, and shipped content isn't secret.`);
    }
    if (!laterOk) error('BAD_CONTENT', `${where}: whenAddedLater is an object, column to value.`);
    for (const name of laterKeys) {
      const policy = String(c.columns?.[name] ?? c.policy ?? 'OFFER');
      if (name === String(c.key)) error('BAD_CONTENT', `${where}: whenAddedLater can't set the key column "${name}"; it never changes.`);
      else if (shipped.has(name) && policy !== 'ADD') error('BAD_CONTENT', `${where}: whenAddedLater sets "${name}", whose policy is ${policy}. A column the rows also have takes policy ADD.`);
    }
    const keys = (c.rows ?? []).map((row: Json) => String(row[c.key] ?? '').trim());
    if (keys.includes('')) error('BAD_CONTENT', `${where}: every row needs "${String(c.key)}".`);
    const twice = keys.find((k: string, i: number) => k && keys.indexOf(k) !== i);
    if (twice !== undefined) error('BAD_CONTENT', `${where} has two rows with ${String(c.key)} "${twice}".`);
  }

  // Secrets
  for (const name of secretNames) {
    if (input.localSecrets === null) warn('NO_LOCAL_SECRET', `SecretRef "${name}": there is no .env.test, so nothing checks its value here. The deploy needs it in the tenant.`);
    else if (!input.localSecrets.includes(name)) error('MISSING_SECRET', `SecretRef "${name}" has no value in .env.test.`);
  }

  // Variables
  const declared: Json = m.variables ?? {};
  if (input.variables) {
    for (const name of Object.keys(declared)) {
      const v = declared[name];
      if (v.required && !(name in input.variables) && (v.defaultValue === undefined || v.defaultValue === null)) error('MISSING_VARIABLE', `Variable "${name}" is required, and the stage doesn't set it.`);
    }
  }
  const text = JSON.stringify({ resources: res, apps: m.apps, permissions: m.permissions });
  for (const v of new Set(matchAll(VARIABLE, text).map((x) => x[1]!))) {
    if (!(v in declared) && !/^(user|principal)\./.test(v)) warn('UNDECLARED_VARIABLE', `{{${v}}} is used, but no variable by that name is declared, so it stays as text.`);
  }

  // Permissions
  const p: Json = m.permissions ?? {};
  const tableOk = (where: string, table: string, rules: Json[] | undefined): void => {
    if (kindOf.get(table) !== 'tables') {
      error('UNDECLARED_TABLE', `${where}: "${table}" is not a project table.`);
      return;
    }
    const names = new Set((columnsOf.get(table) ?? []).map((c) => String(c.columnName ?? c.name)));
    for (const r of rules ?? []) if (!names.has(String(r.columnName))) error('BAD_COLUMN', `${where}: column "${String(r.columnName)}" is not on table "${table}".`);
  };
  const predicateOk = (where: string, v: Json): void => {
    try {
      normalizePredicate(v, where);
    } catch (e) {
      error('BAD_PREDICATE', (e as Error).message);
    }
  };
  const roles = new Set<string>((p.roles ?? []).map((r: Json) => String(r.logicalId)));
  for (const t of p.roleOnlyTables ?? []) names('roleOnlyTables', 'tables', 'table', [t]);
  for (const r of p.roles ?? []) {
    if (r.members) {
      const where = `Role "${String(r.logicalId)}": members`;
      names(where, 'tables', 'table', [r.members.table]);
      hasColumns(where, String(r.members.table), [r.members.emailColumn, ...(r.members.where ?? []).map((c: Json) => c.column)].map(String));
      if (!(r.members.where ?? []).length) error('BAD_ROLE', `${where} need a where, such as the column that names the role.`);
      if (!(p.roleOnlyTables ?? []).includes(r.members.table)) error('BAD_ROLE', `${where} come from "${String(r.members.table)}", so make it roleOnly. Otherwise anyone who can write to it could give themselves the role.`);
    }
    for (const tp of r.tablePolicies ?? []) {
      tableOk(`Role "${String(r.logicalId)}"`, String(tp.table), tp.columnRules);
      predicateOk(`Role "${String(r.logicalId)}"`, tp.rowPredicate);
    }
  }
  const teamNames = new Map<string, string>();
  for (const t of p.teams ?? []) {
    const id = String(t.logicalId);
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name) error('BAD_TEAM', `Team "${id}" needs a name.`);
    else if (teamNames.has(name.toLowerCase())) error('BAD_TEAM', `Teams "${teamNames.get(name.toLowerCase())}" and "${id}" are both named "${name}". Roles and grants name a team by its name, so each needs its own.`);
    else teamNames.set(name.toLowerCase(), id);
    if (t.managedBy !== undefined && kindOf.get(String(t.managedBy)) !== 'teams') error('BAD_REFERENCE', `Team "${id}": managedBy names "${String(t.managedBy)}", which isn't a project team.`);
    for (const e of Array.isArray(t.leads) ? t.leads : []) {
      if (typeof e !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(e.trim())) error('BAD_TEAM', `Team "${id}": leads lists "${String(e)}", which isn't an email address.`);
    }
    if (t.directory !== undefined) {
      const sides = ['members', 'leads'].filter((side) => t.directory?.[side] !== undefined);
      const values = (side: string): unknown[] => ['departments', 'titles'].flatMap((f) => (Array.isArray(t.directory?.[side]?.[f]) ? t.directory[side][f] : []));
      if (!sides.length) error('BAD_TEAM', `Team "${id}": a directory rule needs at least one department or title, for members or for leads.`);
      for (const side of sides) if (!values(side).some((v) => typeof v === 'string' && v.trim())) error('BAD_TEAM', `Team "${id}": directory ${side} names no department or title.`);
    }
    if (!(Array.isArray(t.leads) && t.leads.length) && t.managedBy === undefined && t.directory?.leads === undefined) {
      error('BAD_TEAM', `Team "${id}" would have nobody to run it: give it leads (company members' emails), a managedBy team, or a directory rule with a leads side.`);
    }
  }
  for (const rls of p.rowLevelSecurity ?? []) {
    if (!roles.has(String(rls.role))) error('BAD_REFERENCE', `rowLevelSecurity names role "${String(rls.role)}", which is not in permissions.roles.`);
    tableOk(`Row security on "${String(rls.table)}"`, String(rls.table), rls.columnRules);
    predicateOk(`Row security on "${String(rls.table)}"`, rls.rowPredicate);
  }
  for (const g of p.grants ?? []) {
    const kind = kindOf.get(String(g.resource));
    if (!kind || kind === 'roles' || kind === 'teams') error('BAD_REFERENCE', `A grant names "${String(g.resource)}", which is not a project resource.`);
    else if (['content', 'upgradeSteps', 'liveCounts', 'changeLogs', 'bucketFeeds', 'checks', 'uploadTables', 'notifyTargets', 'metrics', 'alarms', 'archives'].includes(kind)) error('BAD_GRANT', `A grant names "${String(g.resource)}" (${kind}), which has no sharing. Grants can name types, secretRefs, appKeys, phoneNumbers and workQueues among the project's other resources.`);
    const level = String(g.level).toUpperCase();
    if (!LEVELS.includes(level)) error('BAD_GRANT', `Unknown level "${String(g.level)}": use VIEW, USE, EDIT or ADMIN, or REVEAL on a secretRef.`);
    else if (kind === 'secretRefs' && !['VIEW', 'READ', 'USE', 'WRITE', 'REVEAL'].includes(level)) error('BAD_GRANT', `Grant on "${String(g.resource)}": Secrets are shared for use: give USE, or REVEAL on a secret marked revealable. Manage a secret in Autessa.`);
    else if (kind === 'appKeys' && !['VIEW', 'READ', 'USE', 'WRITE'].includes(level)) error('BAD_GRANT', `Grant on "${String(g.resource)}": App keys are use-only: give USE. Nobody can view, rotate or widen a key through a grant.`);
    else if (kind !== 'secretRefs' && kind !== 'appKeys' && level === 'REVEAL') error('BAD_GRANT', `Grant on "${String(g.resource)}": REVEAL is only for secretRefs.`);
  }
  for (const k of p.apiKeyScopes ?? []) {
    for (const ref of k.resources ?? []) {
      if (!['tables', 'tools', 'agents', 'managers', 'webhooks'].includes(kindOf.get(String(ref)) ?? '')) error('BAD_REFERENCE', `apiKeyScopes "${String(k.keyName)}": "${String(ref)}" is not a project table, tool, agent, manager or webhook.`);
    }
  }
  for (const f of m.firewallPolicies ?? []) {
    if (kindOf.get(String(f.agent)) !== 'agents') error('BAD_REFERENCE', `firewallPolicies: "${String(f.agent)}" is not a project agent.`);
  }

  // Apps
  for (const a of m.apps ?? []) {
    const id = String(a.logicalId);
    if (!a.name) error('BAD_APP', `App "${id}" needs a name.`);
    if (a.entry && !(a.files ?? []).some((f: Json) => f.path === a.entry)) error('BAD_APP', `App "${id}": entry "${String(a.entry)}" is not one of its files.`);
    const mode = String(a.auth?.mode ?? '');
    if (mode === 'AUTH_CODE') error('BAD_APP', `App "${id}": AUTH_CODE would put the code in the project. Use CUSTOM_AUTH or TOKEN.`);
    if (['PUBLIC', 'CUSTOM_AUTH', 'TOKEN'].includes(mode) && !a.auth?.publicSlug) error('BAD_APP', `App "${id}": auth.publicSlug is required for ${mode}.`);
    if (a.grants !== undefined && a.grants !== null) {
      const g = a.grants as Json;
      if (mode === 'COMPANY_MEMBERS') error('BAD_APP_GRANT', `App "${id}": a COMPANY_MEMBERS app acts as each viewer, so grants don't apply. Remove grants, or use another auth mode.`);
      for (const k of Object.keys(g)) if (!['tools', 'agents', 'managers', 'tables'].includes(k)) error('BAD_APP_GRANT', `App "${id}": grants has no "${k}". It takes tools, agents, managers and tables.`);
      const named = (list: Json, kind: string, label: string): void => {
        for (const ref of (Array.isArray(list) ? list : []) as Json[]) {
          if (kindOf.get(String(ref)) !== kind) error('BAD_APP_GRANT', `App "${id}": grants.${label} names "${String(ref)}", which is not a ${label.slice(0, -1)} in the project.`);
        }
      };
      named(g.tools, 'tools', 'tools');
      named(g.agents, 'agents', 'agents');
      named(g.managers, 'managers', 'managers');
      for (const t of (Array.isArray(g.tables) ? g.tables : []) as Json[]) {
        if (kindOf.get(String(t?.table)) !== 'tables') error('BAD_APP_GRANT', `App "${id}": grants.tables names "${String(t?.table)}", which is not a table in the project.`);
        const ops = Array.isArray(t?.operations) ? t.operations : [];
        if (!ops.length) error('BAD_APP_GRANT', `App "${id}": grants.tables entry "${String(t?.table)}" needs operations (READ, WRITE or DELETE).`);
        for (const o of ops) if (!['READ', 'WRITE', 'DELETE'].includes(String(o))) error('BAD_APP_GRANT', `App "${id}": "${String(o)}" is not a table operation. Use READ, WRITE or DELETE.`);
      }
    }
    for (const f of a.files ?? []) {
      const text2 = input.appText?.[String(f.hash)];
      if (text2 !== undefined) checkRefs(`App "${id}", file ${String(f.path)},`, text2);
    }
  }
  return { errors, warnings, counts };
}

export function formatChecks(r: CheckResult): string {
  const lines: string[] = [];
  const parts = Object.keys(r.counts).filter((k) => r.counts[k]).map((k) => `${r.counts[k]} ${k}`);
  lines.push(`Would deploy: ${parts.join(', ') || 'nothing'}`);
  for (const w of r.warnings) lines.push(`  note   ${w.message}`);
  for (const e of r.errors) lines.push(`  ERROR  [${e.code}] ${e.message}`);
  lines.push('', r.errors.length ? `${r.errors.length} problem${r.errors.length === 1 ? '' : 's'} to fix before deploying.` : 'Ready to deploy.');
  return lines.join('\n');
}
