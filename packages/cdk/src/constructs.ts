/**
 * The Autessa CDK: describe your tenant's resources in TypeScript, then build, diff and deploy.
 *
 *   const project = new Project({ name: 'support-desk' });
 *   const faq = new Table(project, 'Faq', { columns: [{ name: 'answer', type: 'LONG_TEXT' }], vectorize: ['answer'] });
 *   new Agent(project, 'SupportAgent', { instructions: 'Answer from the FAQ.', model: 'small', table: faq });
 *   export default project;
 *
 * Every resource has a `logicalId`, unique in the project. Deploys match on it, so renaming a
 * logicalId means "delete the old resource and create a new one".
 */
import type {
  ExternalAgentRouting,
  ManifestColumn,
  ManifestV2_agentFirewall,
  ManifestV2_apiKeyScope,
  ManifestV2_appAuth,
  ManifestV2_authGate,
  ManifestV2_disclosure,
  ManifestV2_companyFirewallSettings,
  ManifestV2_grant,
  ManifestV2_level,
  ManifestV2_principal,
  ManifestV2_role,
  ManifestV2_rowLevelSecurity,
  ManifestV2_team,
  ManifestV2_teamDirectory,
  ManifestV2_toolCallChecks,
  ManifestV2_appCapability,
  ManifestV2_variable,
} from '@autessa/core';
import { FIREWALL_POLICY_GONE, firewallConfigProblems, firewallReferences, companyFirewallProblems, oldToolSettings, toolSettingProblems } from './harness/core/firewall';

export const PROJECT_BRAND = Symbol.for('autessa.sdk.project');

/** Anything that can be referenced: a construct or its logicalId. */
export type Ref<T extends Resource = Resource> = T | string;

export function refId(ref: Ref | undefined): string | undefined {
  if (ref === undefined) return undefined;
  return typeof ref === 'string' ? ref : ref.logicalId;
}

function refIds(refs: readonly Ref[] | undefined): string[] | undefined {
  return refs?.map((r) => refId(r)!);
}

const LOGICAL_ID = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

/** Kinds of resources, matching the manifest's sections. */
export type ResourceKind =
  | 'Table'
  | 'AnalyticsTable'
  | 'Type'
  | 'Tool'
  | 'Agent'
  | 'Manager'
  | 'Trigger'
  | 'ScheduledEvent'
  | 'Webhook'
  | 'McpServer'
  | 'ExternalConnector'
  | 'App'
  | 'PhoneNumber'
  | 'AppKey'
  | 'WorkQueue'
  | 'Content'
  | 'UpgradeStep'
  | 'LiveCount'
  | 'ChangeLog'
  | 'Archive'
  | 'BucketFeed'
  | 'Check'
  | 'UploadTable'
  | 'NotifyTarget'
  | 'Metric'
  | 'Alarm'
  | 'ExternalAgent'
  | 'CompanyFirewallSettings'
  | 'SecretRef'
  | 'Role'
  | 'Team'
  | 'Grant'
  | 'ApiKeyScope';

export abstract class Resource {
  abstract readonly kind: ResourceKind;
  constructor(
    readonly project: Project,
    readonly logicalId: string,
  ) {
    if (!LOGICAL_ID.test(logicalId)) {
      throw new Error(
        `"${logicalId}" is not a valid logicalId. Use letters, digits, "_" or "-", starting with a letter.`,
      );
    }
    project.register(this);
  }

  /**
   * The token for this resource's tenant id inside a script or an app file: `{{ref:<logicalId>}}`.
   * The deploy fills it in once everything exists, so tools can call each other in a circle.
   */
  get idRef(): string {
    return `{{ref:${this.logicalId}}}`;
  }

  /** logicalIds this resource refers to (used for deploy ordering). */
  dependencies(): string[] {
    return [];
  }
}

// ---------------------------------------------------------------- Project

export interface ProjectProps {
  name: string;
  description?: string;
  /** Free-form tags shown in the Autessa UI. */
  tags?: string[];
}

/** The root of an Autessa CDK project. Export it as the default from autessa.config.ts. */
export class Project {
  readonly [PROJECT_BRAND] = true;
  readonly name: string;
  readonly description: string | undefined;
  readonly tags: string[] | undefined;
  private readonly byId = new Map<string, Resource>();
  private readonly vars = new Map<string, Variable>();

  constructor(props: ProjectProps) {
    if (!props?.name) throw new Error('Project needs a name.');
    this.name = props.name;
    this.description = props.description;
    this.tags = props.tags;
  }

  /** @internal */
  register(r: Resource): void {
    if (this.byId.has(r.logicalId)) {
      throw new Error(`Duplicate logicalId "${r.logicalId}". Each resource needs a unique logicalId.`);
    }
    this.byId.set(r.logicalId, r);
  }

  /** @internal */
  registerVariable(v: Variable): void {
    if (this.vars.has(v.name)) throw new Error(`Duplicate variable "${v.name}".`);
    this.vars.set(v.name, v);
  }

  get resources(): Resource[] {
    return [...this.byId.values()];
  }

  get variables(): Variable[] {
    return [...this.vars.values()];
  }

  find(logicalId: string): Resource | undefined {
    return this.byId.get(logicalId);
  }

  /** Declares a stage variable and returns it. Use `variable.token` (or `${variable}`) in any string. */
  variable(name: string, props: Omit<VariableProps, 'name'> = {}): Variable {
    return new Variable(this, { name, ...props });
  }
}

export function isProject(x: unknown): x is Project {
  return typeof x === 'object' && x !== null && (x as Record<symbol, unknown>)[PROJECT_BRAND] === true;
}

// ---------------------------------------------------------------- Variables and secrets

export interface VariableProps {
  name: string;
  description?: string;
  /** Deploys fail when a required variable has no value for the stage. Default true when there is no default. */
  required?: boolean;
  default?: string | number | boolean;
  /** Mask the value in diff output. */
  sensitive?: boolean;
}

/** Text that a deploy fills in: a stage variable's `{{name}}`, or `{{ref:<logicalId>}}`. */
export type Placeholder = `{{${string}}}`;

/** A value that differs per stage (set in autessa.stages.yaml). */
export class Variable {
  readonly name: string;
  readonly props: VariableProps;
  constructor(project: Project, props: VariableProps) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(props.name)) {
      throw new Error(`"${props.name}" is not a valid variable name. Use letters, digits and "_".`);
    }
    this.name = props.name;
    this.props = props;
    project.registerVariable(this);
  }

  /** The placeholder the server replaces at deploy time with the stage's value: `{{<name>}}`. */
  get token(): Placeholder {
    return `{{${this.name}}}`;
  }

  toString(): string {
    return this.token;
  }

  toManifest(): ManifestV2_variable {
    return {
      ...(this.props.description ? { description: this.props.description } : {}),
      required: this.props.required ?? this.props.default === undefined,
      ...(this.props.default !== undefined ? { defaultValue: String(this.props.default) } : {}),
    };
  }
}

export interface SecretRefProps {
  /** The secret's name in the tenant's Autessa Secrets. */
  name: string;
  description?: string;
}

/**
 * An existing Autessa Secret, by name only. Values live in Autessa Secrets and never in code:
 * deploy checks the secret exists in the tenant, and never creates or reads one.
 */
export class SecretRef extends Resource {
  readonly kind = 'SecretRef' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: SecretRefProps,
  ) {
    super(project, logicalId);
    if (!props?.name) throw new Error(`SecretRef ${logicalId} needs a name.`);
    for (const k of Object.keys(props)) {
      if (k !== 'name' && k !== 'description') {
        throw new Error(`SecretRef ${logicalId}: "${k}" is not allowed. A SecretRef is a name only; keep secret values in Autessa Secrets.`);
      }
    }
  }
}

// ---------------------------------------------------------------- Data

export type ColumnType = ManifestColumn['type'];

export interface ColumnProps {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  default?: unknown;
  indexed?: boolean;
  /**
   * Hidden from people and keys without unmask permission. Setting it on a column that already exists is a deploy change:
   * its values are sealed in the background. A masked column can't be unmasked.
   */
  masked?: boolean;
  /** Marks personal or regulated data. */
  sensitive?: boolean;
  /** Choices for SINGLE_SELECT and MULTI_SELECT. */
  options?: string[];
  /** A note kept with the column (shown in the table editor and to AI assistants). */
  comment?: string;
  /**
   * A foreign key: the column holds the id of a row of another table of this project (INTEGER is usual). It can't be
   * masked. The deploy creates the other table first. A table can't refer to itself or be part of a circle.
   */
  references?: Ref<Table>;
  /**
   * Word search on a masked SHORT_TEXT or LONG_TEXT column: the value is a list of words separated by spaces, and a
   * `CONTAINS` filter finds rows holding a word. Not with `indexed`. Can only be set when the column is created.
   */
  wordSearch?: boolean;
  /**
   * INTEGER columns only. Every INTEGER column a deploy creates is already 64-bit; leave this out. Set `64` to upgrade a
   * column an older install still has as 32-bit (values and linked row ids past 2,147,483,647): its index is rebuilt in
   * the background and no row is rewritten. A 64-bit column never goes back to 32-bit.
   */
  integerBits?: 64;
}

export interface RlsPolicyProps {
  name?: string;
  /** `READ` limits which rows the roles see. With `WRITE` or `DELETE`, writes are held to the same rows. */
  operations: Array<'READ' | 'WRITE' | 'DELETE'>;
  /** Row filter, in the AutessaDB role API's `rowPredicate` shape (`{whereGroups, groupsLogicalOperator}`). */
  predicate: Record<string, unknown>;
  /** The project roles the policy applies to (at least one). */
  roles: Ref<Role>[];
  /** Per-column visibility and masking for these roles. Each names a column of the table, or `id`, `created_at` or `updated_at`. */
  columnRules?: Array<{ columnName: string; visibility?: string; maskStrategy?: string; writable?: boolean }>;
  /**
   * Writes are held to rows that match this filter instead of `predicate` (`writeCheck: CUSTOM`). Needs `WRITE` or
   * `DELETE`.
   */
  writePredicate?: Record<string, unknown>;
}

export interface TableProps {
  name?: string;
  columns: ColumnProps[];
  /**
   * Unique and multi-column indexes, built by the deploy (a unique index the rows already break stops the preview).
   * An index may also name the built-in columns `id`, `created_at` and `updated_at`, for example
   * `['request_ref', 'stage', 'updated_at', 'id']` to page through one request's rows in order.
   */
  indexes?: Array<{ columns: string[]; unique?: boolean }>;
  /** Row-level security: who may read, write or delete which rows. */
  rowLevelSecurity?: Record<string, RlsPolicyProps>;
  /** Make this table a knowledge base agents can search. */
  knowledgeBase?: boolean;
  /** Columns to embed for vector search. */
  vectorize?: string[];
  /** Rows for the first deploy. The deploy API accepts these but does not write them yet, so don't rely on them. */
  seedData?: Record<string, unknown>[];
  tags?: string[];
  /** Rows can be added but never changed or deleted. */
  appendOnly?: boolean;
  /**
   * Only someone with a role on it, or its admins, may use this table. Without it, anyone the table is shared with who has
   * no role sees every row. A deploy turns this on, never off.
   */
  roleOnly?: boolean;
  /**
   * Row sharing: rows can be shared with people, teams or the whole company (`autessa.autessadb.shares`). With `group` and
   * `groupColumn`, the row whose `groupColumn` holds K is in share group (`group`, K): sharing the group shares every such
   * row, in every table naming the same group, including rows added later. A new row is shared with whoever wrote it (a
   * new group is claimed by its first writer). A role limits the table to the rows shared with each person with
   * `predicate: ROW_SHARED`. Set when the table is created; a deploy can't change it later.
   */
  rowShares?: RowShareProps;
}

export interface RowShareProps {
  /** The share group the rows belong to, such as `myapp:request`: 1-100 of a-z, 0-9, `_`, `-`, `.`, `:`. */
  group?: string;
  /** The indexed SHORT_TEXT column holding each row's group key (not masked). Set with `group`. */
  groupColumn?: string;
}

/** The row predicate for "the rows shared with this person" (needs `rowShares` on the table). */
export const ROW_SHARED: Record<string, unknown> = Object.freeze({ kind: 'ROW_SHARE' });

const SHARE_GROUP_NAME = /^[a-z0-9][a-z0-9_.:-]{0,99}$/;

export class Table extends Resource {
  readonly kind = 'Table' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: TableProps,
  ) {
    super(project, logicalId);
    const names = new Set<string>();
    for (const c of props.columns) {
      if (names.has(c.name)) throw new Error(`Table ${logicalId} has two columns named "${c.name}".`);
      names.add(c.name);
    }
    for (const v of props.vectorize ?? []) {
      if (!names.has(v)) throw new Error(`Table ${logicalId}: vectorize column "${v}" is not a column.`);
    }
    for (const c of props.columns) {
      const where = `Table ${logicalId}, column "${c.name}"`;
      if (c.references !== undefined) {
        if (c.masked) throw new Error(`${where}: a foreign key can't be masked.`);
        if (refId(c.references) === logicalId) throw new Error(`${where}: a table can't refer to itself.`);
      }
      if (c.wordSearch) {
        if (!c.masked) throw new Error(`${where}: wordSearch needs a masked column.`);
        if (c.type !== 'SHORT_TEXT' && c.type !== 'LONG_TEXT') throw new Error(`${where}: wordSearch needs SHORT_TEXT or LONG_TEXT.`);
        if (c.indexed) throw new Error(`${where}: a wordSearch column can't also be indexed.`);
      }
      if (c.integerBits !== undefined) {
        if (c.integerBits !== 64) throw new Error(`${where}: integerBits can only be 64.`);
        if (c.type !== 'INTEGER') throw new Error(`${where}: integerBits is for INTEGER columns.`);
      }
    }
    if (props.rowShares) {
      const { group, groupColumn } = props.rowShares;
      if ((group === undefined) !== (groupColumn === undefined)) {
        throw new Error(`Table ${logicalId}: rowShares needs both group and groupColumn, or neither.`);
      }
      if (group !== undefined && !SHARE_GROUP_NAME.test(group)) {
        throw new Error(`Table ${logicalId}: rowShares group "${group}" must be 1-100 of a-z, 0-9, '_', '-', '.' or ':', starting with a letter or digit.`);
      }
      if (groupColumn !== undefined) {
        const col = props.columns.find((c) => c.name === groupColumn);
        if (!col) throw new Error(`Table ${logicalId}: rowShares groupColumn "${groupColumn}" is not a column.`);
        if (col.type !== 'SHORT_TEXT') throw new Error(`Table ${logicalId}: rowShares groupColumn "${groupColumn}" must be SHORT_TEXT.`);
        if (col.masked) throw new Error(`Table ${logicalId}: rowShares groupColumn "${groupColumn}" can't be masked: it holds the group's id.`);
        // The share check finds a group's rows through this index, so it stays a lookup on a table of any size.
        if (!col.indexed) throw new Error(`Table ${logicalId}: rowShares groupColumn "${groupColumn}" must be indexed.`);
      }
    }
    const builtIn = new Set(['id', 'created_at', 'updated_at']);
    for (const [id, p] of Object.entries(props.rowLevelSecurity ?? {})) {
      if ((p.predicate as { kind?: unknown } | undefined)?.kind === 'ROW_SHARE' && !props.rowShares) {
        throw new Error(`Table ${logicalId}: row-level security "${id}" uses ROW_SHARED, so the table needs rowShares.`);
      }
      const writes = p.operations.some((o) => o === 'WRITE' || o === 'DELETE');
      if (p.writePredicate !== undefined && !writes) {
        throw new Error(`Table ${logicalId}: row-level security "${id}" has a writePredicate, so it needs WRITE or DELETE.`);
      }
      for (const rule of p.columnRules ?? []) {
        if (!names.has(rule.columnName) && !builtIn.has(rule.columnName)) {
          throw new Error(`Table ${logicalId}: a row-level security column rule names "${rule.columnName}", which is not a column.`);
        }
      }
    }
    for (const ix of props.indexes ?? []) {
      for (const n of ix.columns) {
        if (!names.has(n) && !builtIn.has(n)) throw new Error(`Table ${logicalId}: index column "${n}" is not a column.`);
      }
      if (ix.columns.every((n) => builtIn.has(n) && !names.has(n))) {
        throw new Error(`Table ${logicalId}: an index of only built-in columns (${ix.columns.join(', ')}) is already there.`);
      }
    }
  }

  override dependencies(): string[] {
    const roles = Object.values(this.props.rowLevelSecurity ?? {}).flatMap((p) => refIds(p.roles) ?? []);
    const tables = this.props.columns.flatMap((c) => (c.references !== undefined ? [refId(c.references)!] : []));
    return [...roles, ...tables];
  }

  /** @internal */
  rlsPolicies(): ManifestV2_rowLevelSecurity[] {
    return rlsPoliciesOf(this.logicalId, this.props.rowLevelSecurity);
  }
}

function rlsPoliciesOf(table: string, policies: Record<string, RlsPolicyProps> | undefined): ManifestV2_rowLevelSecurity[] {
  const out: ManifestV2_rowLevelSecurity[] = [];
  const seen = new Set<string>();
  for (const [id, p] of Object.entries(policies ?? {})) {
    const roles = refIds(p.roles) ?? [];
    if (!roles.length) throw new Error(`Table ${table}: row-level security "${id}" needs at least one role.`);
    const writes = p.operations.some((o) => o === 'WRITE' || o === 'DELETE');
    if (p.writePredicate !== undefined && !writes) {
      throw new Error(`Table ${table}: row-level security "${id}" has a writePredicate, so it needs WRITE or DELETE.`);
    }
    for (const role of roles) {
      if (seen.has(role)) throw new Error(`Table ${table}: role "${role}" has two row-level security policies. Combine them into one.`);
      seen.add(role);
      out.push({
        table,
        role,
        rowPredicate: p.predicate,
        ...(p.columnRules ? { columnRules: p.columnRules } : {}),
        // Read-only leaves writeCheck out: the platform stores none given as NONE.
        ...(p.writePredicate !== undefined
          ? { writeCheck: 'CUSTOM' as const, writePredicate: p.writePredicate }
          : writes ? { writeCheck: 'SAME_AS_READ' as const } : {}),
      });
    }
  }
  return out;
}

export type AnalyticsType =
  | 'STRING'
  | 'LONG'
  | 'INT'
  | 'DOUBLE'
  | 'DECIMAL'
  | 'BOOLEAN'
  | 'DATE'
  | 'TIMESTAMP'
  | 'TIMESTAMPTZ'
  | 'STRING_LIST'
  | 'JSON'
  | 'STRUCT'
  | 'ARRAY'
  | 'MAP'
  | 'IP';

/** A type and what it needs: `precision` and `scale` for DECIMAL, `fields` for STRUCT, `elementType` for ARRAY, `valueType` for MAP. */
export interface AnalyticsShape {
  type: AnalyticsType;
  /** DECIMAL: total digits, 1 to 38. */
  precision?: number;
  /** DECIMAL: digits after the decimal point. */
  scale?: number;
  /** STRUCT: the named fields, in order. */
  fields?: Array<AnalyticsShape & { name: string; sourceName?: string }>;
  /** ARRAY: what each item is. */
  elementType?: AnalyticsShape;
  /** MAP: what each value is. Keys are always text. */
  valueType?: AnalyticsShape;
  /** TIMESTAMP and TIMESTAMPTZ: how a load reads a number. Without it, numbers are refused. */
  sourceFormat?: 'EPOCH_SECONDS' | 'EPOCH_MILLIS' | 'EPOCH_MICROS';
}

export interface AnalyticsColumnProps extends AnalyticsShape {
  /** Lowercase letters, digits and underscores: this is the name SQL uses. */
  name: string;
  nullable?: boolean;
  /** Encrypted, and hidden from people and keys without unmask permission. STRING only. */
  masked?: boolean;
  comment?: string;
  /** The key a load reads this column from, when it isn't the column name. */
  sourceName?: string;
  /** Other names agents may use for this column. */
  synonyms?: string[];
  /** Holds personal data. */
  pii?: boolean;
  /** Unit of measure, such as `USD` or `ms`. */
  unit?: string;
}

export interface AnalyticsTableProps {
  name?: string;
  columns: AnalyticsColumnProps[];
  /** The name SQL queries use. Defaults to the table name in snake_case. */
  sqlName?: string;
  /** How rows are split into files, at most two. A query that filters on these reads less data. `width` is for BUCKET and TRUNCATE. */
  partitionBy?: Array<{ column: string; transform?: 'IDENTITY' | 'YEAR' | 'MONTH' | 'DAY' | 'HOUR' | 'BUCKET' | 'TRUNCATE'; width?: number }>;
  /** The order rows are kept in inside each file. */
  sortBy?: Array<{ column: string; direction?: 'ASC' | 'DESC'; nullOrder?: 'NULLS_FIRST' | 'NULLS_LAST' }>;
  /** Row-level security: who may read which rows. */
  rowLevelSecurity?: Record<string, RlsPolicyProps>;
}

const SQL_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** A columnar table for large volumes of events or records, queried with SQL. Use `Table` for rows people edit. */
export class AnalyticsTable extends Resource {
  readonly kind = 'AnalyticsTable' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: AnalyticsTableProps,
  ) {
    super(project, logicalId);
    const fail = (why: string): never => {
      throw new Error(`AnalyticsTable ${logicalId}: ${why}`);
    };
    if (!props?.columns?.length) fail('needs at least one column.');
    if (props.sqlName !== undefined && !SQL_NAME.test(props.sqlName)) fail(`sqlName "${props.sqlName}" must use lowercase letters, digits and underscores.`);
    const columns = new Map<string, AnalyticsColumnProps>();
    for (const c of props.columns) {
      if (!SQL_NAME.test(c.name)) fail(`column "${c.name}" must use lowercase letters, digits and underscores.`);
      if (columns.has(c.name)) fail(`has two columns named "${c.name}".`);
      if (c.masked && c.type !== 'STRING') fail(`column "${c.name}" can't be masked: only STRING columns can.`);
      columns.set(c.name, c);
    }
    if ((props.partitionBy?.length ?? 0) > 2) fail('can be partitioned by at most two columns.');
    for (const p of props.partitionBy ?? []) {
      const needsWidth = p.transform === 'BUCKET' || p.transform === 'TRUNCATE';
      if (needsWidth && !(p.width && p.width > 0)) fail(`partitionBy "${p.column}" with ${p.transform} needs a width above 0.`);
    }
    for (const [setting, list] of [['partitionBy', props.partitionBy], ['sortBy', props.sortBy]] as const) {
      for (const { column } of list ?? []) {
        if (!columns.has(column)) fail(`${setting} column "${column}" is not a column.`);
        if (columns.get(column)!.masked) fail(`${setting} can't use the masked column "${column}".`);
      }
    }
  }

  override dependencies(): string[] {
    return Object.values(this.props.rowLevelSecurity ?? {}).flatMap((p) => refIds(p.roles) ?? []);
  }

  /** @internal */
  rlsPolicies(): ManifestV2_rowLevelSecurity[] {
    return rlsPoliciesOf(this.logicalId, this.props.rowLevelSecurity);
  }
}

export interface TypeProps {
  /** Name in the company's script library. Default the logicalId. */
  name?: string;
  description?: string;
  /** Path to the AutessaScript source, relative to the project, for example `types/order.as`. */
  source?: string;
  /** Inline AutessaScript source, instead of `source`. */
  script?: string;
}

/** A shared AutessaScript type (types/*.as), kept in the company's script library under its name. */
export class Type extends Resource {
  readonly kind = 'Type' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: TypeProps,
  ) {
    super(project, logicalId);
    if (!props?.source === !props?.script) throw new Error(`Type ${logicalId} needs exactly one of source or script.`);
  }
}

// ---------------------------------------------------------------- Firewall settings

/** Settings as the deploy API takes them, with the project's tools and MCP servers in place of IDs, and variables anywhere. */
type Settings<T> = T extends undefined
  ? T
  : T extends readonly (infer Item)[]
  ? Settings<Item>[]
  : T extends object
    ? { [K in keyof T]: K extends 'toolId' ? Ref<Tool> : K extends 'mcpServerId' ? Ref<McpServer> : K extends 'value' ? T[K] : Settings<T[K]> }
    : T | Placeholder;

/**
 * An agent's whole firewall config. A setting that isn't here has its default, so taking one out of the code puts it back. `{}` is a
 * firewall with every default: it only records.
 *
 *   firewall: {
 *     userInputs: { promptInjection: 'BLOCK' },
 *     data: { sensitiveRecordLimits: [{ toolId: lookup, max: 20, scope: 'PERSON', window: 'DAY' }] },
 *   }
 */
export type AgentFirewall = Settings<ManifestV2_agentFirewall>;

/** What an agent may do with a tool. `WAIT_FOR_APPROVAL`: a company admin approves the call first. */
export type ToolPermission = 'ALLOWED' | 'VERIFY_FIRST' | 'WAIT_FOR_APPROVAL' | 'BLOCKED';

/** "Sensitive records": whether a tool returns sensitive data, and how its records are counted. */
export type ToolDisclosure = Settings<ManifestV2_disclosure>;

/** What is looked for each time a tool is called, for every agent that uses it and whose firewall is on. */
export type ToolCallChecks = Settings<ManifestV2_toolCallChecks>;

/** The resources in `settings` by their logicalId, at any depth. */
function byLogicalId(settings: unknown): unknown {
  if (settings instanceof Resource) return settings.logicalId;
  if (Array.isArray(settings)) return settings.map(byLogicalId);
  if (typeof settings !== 'object' || settings === null) return settings;
  return Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined).map(([k, v]) => [k, byLogicalId(v)]));
}

/** Refuses settings the deploy API would. `where` starts the message. */
function refuse(where: string, problems: string[]): void {
  if (problems.length) throw new Error(`${where}${problems.join(' ')}`);
}

/** A config as the manifest has it, checked. */
function firewallConfig(where: string, firewall: AgentFirewall, external: boolean): Record<string, unknown> {
  const config = byLogicalId(firewall);
  refuse(`${where}, firewall: `, firewallConfigProblems(config, external));
  return config as Record<string, unknown>;
}

// ---------------------------------------------------------------- Tools, agents, managers

/** One thing a caller keys in for an `APP_RECORD` gate. */
export interface VerifyField {
  /** The verifier tool's private argument. */
  name: string;
  /** What the caller is asked. */
  prompt: string;
  /** Default 1. */
  minDigits?: number;
  /** Default 32. */
  maxDigits?: number;
}

export type AuthGateMethod = NonNullable<ManifestV2_authGate['methods']>[number];

/**
 * Verify before use: before any agent runs the tool, the person proves who they are, also when the agent's firewall is off.
 * With `APP_RECORD`, a caller who isn't a member keys in `verifyFields`, `verifierTool` checks them against the app's
 * own records and answers `{ verified, subject }`, and `subject` fills `subjectArg`, so the tool acts only for them.
 */
export interface AuthGate {
  /** `ON` (the default here, since you wrote a gate) or `OFF`. */
  status?: 'ON' | 'OFF' | Placeholder;
  /** The person must pass all of them. Leave out for the company's, from Company Firewall Settings; one is enough then. */
  methods?: AuthGateMethod[];
  /** With `PASSPHRASE`: the passphrase's name in the company. Never the phrase itself. */
  passphrase?: string;
  /** How long verifying lasts for this tool, 1 to 1440. Leave out for as long as Company Firewall Settings say. */
  verifiedForMinutes?: number | Placeholder;
  /** `APP_RECORD`: the tool that checks what the caller keys in. */
  verifierTool?: Ref<Tool>;
  /** `APP_RECORD`: what the caller keys in, at most four. */
  verifyFields?: VerifyField[];
  /** `APP_RECORD`: the argument of this tool that the verified person's id always fills. */
  subjectArg?: string;
}

function checkAuthGate(logicalId: string, g: AuthGate): void {
  const fail = (why: string): never => {
    throw new Error(`Tool ${logicalId}: ${why}`);
  };
  const methods = g.methods ?? [];
  if (g.methods && !methods.length) fail('authGate.methods is empty. Leave it out for the usual methods.');
  if (methods.includes('PASSPHRASE') && !g.passphrase) fail('authGate needs passphrase with PASSPHRASE: its name, never the phrase itself.');
  if (!methods.includes('APP_RECORD')) {
    if (g.subjectArg) fail('authGate.subjectArg works with APP_RECORD.');
    return;
  }
  if (!g.verifierTool) fail('authGate needs verifierTool with APP_RECORD.');
  if (!g.verifyFields?.length) fail('authGate needs verifyFields with APP_RECORD: what the caller keys in.');
  if (g.verifyFields!.length > 4) fail('authGate.verifyFields can ask for at most 4 things.');
  for (const f of g.verifyFields!) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(f.name ?? '') || !f.prompt?.trim()) fail('each authGate.verifyFields entry needs a name (letters, digits, _) and a prompt.');
    const min = f.minDigits ?? 1;
    const max = f.maxDigits ?? 32;
    if (min < 1 || max > 32 || min > max) fail(`authGate.verifyFields "${f.name}" takes between 1 and 32 digits.`);
  }
}

function authGateSettings({ verifierTool, ...gate }: AuthGate): Record<string, unknown> {
  const out = { status: 'ON', ...gate, verifierToolId: refId(verifierTool) };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

/**
 * Settings the platform reads from the tool's config envelope (`tool.toolConfig`), not from `tool` itself:
 * `skipExecutionHistory`, `invokableBy` and `runAs`. Given at the top level of `tool` they were silently dropped
 * on deploy, so a "private" tool stayed directly callable and kept history. Moves them into `toolConfig`;
 * a value already in `toolConfig` wins when both are given and they agree, and a disagreement is an error.
 */
export const TOOL_ENVELOPE_FLAGS = ['skipExecutionHistory', 'invokableBy', 'runAs'] as const;
export function withEnvelopeFlags(logicalId: string, tool: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!tool) return tool;
  const top = TOOL_ENVELOPE_FLAGS.filter((k) => k in tool);
  if (!top.length) return tool;
  const out: Record<string, unknown> = { ...tool };
  const cfg: Record<string, unknown> = { ...((tool.toolConfig as Record<string, unknown> | undefined) ?? {}) };
  for (const k of top) {
    if (k in cfg && cfg[k] !== tool[k]) throw new Error(`Tool ${logicalId}: ${k} is set to different values in tool and tool.toolConfig. Set it once, in toolConfig.`);
    cfg[k] = tool[k];
    delete out[k];
  }
  out.toolConfig = cfg;
  return out;
}

export interface ToolProps {
  name?: string;
  description?: string;
  /** Path to the AutessaScript source, relative to the project, for example `tools/lookup-order.as`. */
  source?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /**
   * Any other tool settings. `skipExecutionHistory`, `invokableBy` and `runAs` may be given here or in
   * `tool.toolConfig`; either way they are written to `toolConfig`, where the platform reads them.
   */
  tool?: Record<string, unknown>;
  /** The company's connections the tool uses: ExternalConnectors of this project, or their logicalIds. */
  connectors?: Ref<ExternalConnector>[];
  secrets?: Ref<SecretRef>[];
  /** Verify before use. See {@link AuthGate}. */
  authGate?: AuthGate;
  /**
   * Sensitive records. Like `authGate` and `toolCallChecks`, it counts as soon as it is deployed, for every agent that uses the tool.
   * Left out, what is set in the tenant stays; taken out of a project that had it, it goes back to its default.
   */
  disclosure?: ToolDisclosure;
  /** What is looked for in the tool's calls and results. */
  toolCallChecks?: ToolCallChecks;
}

export class Tool extends Resource {
  readonly kind = 'Tool' as const;
  readonly props: ToolProps;
  constructor(
    project: Project,
    logicalId: string,
    props: ToolProps,
  ) {
    super(project, logicalId);
    const settings = { authGate: props.authGate && authGateSettings(props.authGate), disclosure: props.disclosure, toolCallChecks: props.toolCallChecks };
    const old = oldToolSettings(settings).length > 0;
    refuse(`Tool ${logicalId}${old ? ' ' : ': '}`, toolSettingProblems(settings));
    if (props.authGate) checkAuthGate(logicalId, props.authGate);
    this.props = props.tool ? { ...props, tool: withEnvelopeFlags(logicalId, props.tool) } : props;
  }
  /** @internal `authGate`, `disclosure` and `toolCallChecks` as the manifest has them; only those that are set. */
  protection(): Record<string, unknown> {
    const { authGate, disclosure, toolCallChecks } = this.props;
    return {
      ...(authGate ? { authGate: authGateSettings(authGate) } : {}),
      ...(disclosure ? { disclosure: byLogicalId(disclosure) } : {}),
      ...(toolCallChecks ? { toolCallChecks: byLogicalId(toolCallChecks) } : {}),
    };
  }
  override dependencies(): string[] {
    const verifier = refId(this.props.authGate?.verifierTool);
    return [...(refIds(this.props.secrets) ?? []), ...(verifier ? [verifier] : [])];
  }
}

/** Options for the saved payment method tools. */
export interface SavedMethodToolOptions {
  name?: string;
  description?: string;
  /** Optional settings to take as arguments too. The required ones always are, unless `fixed`. */
  inputs?: string[];
  /** Settings with one value, which callers can't change: for example `{ connectorId: '...' }`. */
  fixed?: Record<string, unknown>;
  /** Any other tool settings (`tags`, `invokableBy`...). `skipExecutionHistory`, `invokableBy` and `runAs` are written to `toolConfig`. */
  tool?: Record<string, unknown>;
  authGate?: AuthGate;
  disclosure?: ToolDisclosure;
  toolCallChecks?: ToolCallChecks;
}

interface SavedMethodSpec {
  toolType: string;
  required: readonly string[];
  optional: readonly string[];
}

const SAVED_METHOD_SPECS = {
  saveLink: { toolType: 'AUTESSA_PAYMENTS_SAVE_METHOD_LINK', required: ['connectorId'], optional: ['customerId', 'customerEmail', 'customerName', 'terms', 'returnUrl', 'expiresInHours'] },
  list: { toolType: 'AUTESSA_PAYMENTS_LIST_METHODS', required: ['connectorId', 'customerId'], optional: [] },
  revoke: { toolType: 'AUTESSA_PAYMENTS_REVOKE_METHOD', required: ['connectorId', 'customerId', 'methodId'], optional: [] },
  charge: { toolType: 'AUTESSA_PAYMENTS_CHARGE_SAVED_METHOD', required: ['connectorId', 'customerId', 'methodId', 'amountCents', 'idempotencyKey'], optional: ['description'] },
} as const satisfies Record<string, SavedMethodSpec>;

const INTEGER_SETTINGS: readonly string[] = ['amountCents', 'expiresInHours'];

function savedMethodTool(spec: SavedMethodSpec, project: Project, logicalId: string, o: SavedMethodToolOptions): Tool {
  const fixed = o.fixed ?? {};
  const known = [...spec.required, ...spec.optional];
  const unknown = [...(o.inputs ?? []), ...Object.keys(fixed)].find((k) => !known.includes(k));
  if (unknown) throw new Error(`Tool ${logicalId}: "${unknown}" is not a ${spec.toolType} setting. It has ${known.join(', ')}.`);
  const inputs = known.filter((k) => !(k in fixed) && (spec.required.includes(k) || o.inputs?.includes(k)));
  const config: Record<string, unknown> = { ...fixed };
  const args: Record<string, unknown> = {};
  for (const k of inputs) {
    config[k] = `@@{${k}}`;
    args[k] = { description: k, isRequired: spec.required.includes(k), argumentSchema: { type: INTEGER_SETTINGS.includes(k) ? 'integer' : 'string' } };
  }
  return new Tool(project, logicalId, {
    ...(o.name ? { name: o.name } : {}),
    ...(o.description ? { description: o.description } : {}),
    ...(o.authGate ? { authGate: o.authGate } : {}),
    ...(o.disclosure ? { disclosure: o.disclosure } : {}),
    ...(o.toolCallChecks ? { toolCallChecks: o.toolCallChecks } : {}),
    tool: (() => { const t = withEnvelopeFlags(logicalId, o.tool) ?? {}; return { ...t, toolConfig: { ...((t.toolConfig as Record<string, unknown> | undefined) ?? {}), toolType: spec.toolType, config }, arguments: args }; })(),
  });
}

/** A hosted link where a customer saves a card or bank account and sets their own maximum. Give `customerId` or `customerEmail` in `inputs` or `fixed`. */
export function saveMethodLinkTool(project: Project, logicalId: string, options: SavedMethodToolOptions = {}): Tool {
  const named = [...(options.inputs ?? []), ...Object.keys(options.fixed ?? {})];
  if (!named.includes('customerId') && !named.includes('customerEmail')) throw new Error(`Tool ${logicalId}: name the customer: add customerId or customerEmail to inputs or fixed.`);
  return savedMethodTool(SAVED_METHOD_SPECS.saveLink, project, logicalId, options);
}

/** A customer's saved payment methods, as a receipt shows them. */
export function listMethodsTool(project: Project, logicalId: string, options: SavedMethodToolOptions = {}): Tool {
  return savedMethodTool(SAVED_METHOD_SPECS.list, project, logicalId, options);
}

/** Removes a saved payment method. It stops being chargeable at once. */
export function revokeMethodTool(project: Project, logicalId: string, options: SavedMethodToolOptions = {}): Tool {
  return savedMethodTool(SAVED_METHOD_SPECS.revoke, project, logicalId, options);
}

/** Charges a variable amount to a saved method, up to the customer's maximum. `idempotencyKey` is one per bill. */
export function chargeSavedMethodTool(project: Project, logicalId: string, options: SavedMethodToolOptions = {}): Tool {
  return savedMethodTool(SAVED_METHOD_SPECS.charge, project, logicalId, options);
}

/** `small`, `large`, or a model slug from the catalog. */
export type AgentModel = 'small' | 'large' | (string & {});

/** One of an agent's tools, with what this agent may do with it. */
export interface AgentTool {
  tool: Ref<Tool>;
  /**
   * `ALLOWED` unless set. It counts as soon as it is deployed, also when the agent's firewall is off. Left out, what is set in the
   * tenant stays; taken out of a project that had it, the tool is allowed again.
   */
  permission?: ToolPermission | Placeholder;
}

/** The tool of an entry in an agent's `tools`. */
export function agentTool(entry: Ref<Tool> | AgentTool): AgentTool {
  // By what it has, not by its class: a project can load its own copy of this package.
  return typeof entry === 'object' && 'tool' in entry ? entry : { tool: entry };
}

export interface AgentProps {
  name?: string;
  /** What the agent is told to do. */
  instructions?: string;
  /** `small` (the default), `large`, or a model slug from the catalog. */
  model?: AgentModel;
  /** Tools the agent can call, each a tool or `{ tool, permission }`. */
  tools?: Array<Ref<Tool> | AgentTool>;
  /**
   * The agent's firewall config: everything it checks, limits and asks for. See {@link AgentFirewall}. Left out, the project doesn't
   * manage it, and what is set in the tenant stays. Taken out of a project that had it, it is deleted, and nothing is checked for this
   * agent.
   */
  firewall?: AgentFirewall;
  /** Memory settings, passed to the platform as the agent's `memory`. */
  memory?: boolean | Record<string, unknown>;
  /** The first thing the agent says (voice and chat). */
  greeting?: string;
  /** The voice it speaks with on calls. */
  voice?: string;
  /** The most model turns in one reply, tool calls included. At least 1. */
  maxIterations?: number;
  /** Advanced agent settings, passed through as-is. A key set here wins over the shorthand above. */
  agent?: Record<string, unknown>;
  mcpServer?: Ref<McpServer>;
  /** Knowledge table the agent grounds on. */
  table?: Ref<Table>;
}

/** The platform's names for the two built-in model sizes. */
export const AGENT_MODEL_SIZES: Readonly<Record<string, string>> = { small: 'SMALL_INSTRUCTION_FOLLOWING', large: 'BIG_INSTRUCTION_FOLLOWING' };

/** Keys that name the same setting: one set in the passthrough replaces the shorthand's. */
const AGENT_ALIASES: ReadonlyArray<readonly string[]> = [['agentInstructions', 'instructions'], ['model', 'customModel']];

/** The agent settings the shorthand stands for, in the platform's field names. */
function shorthandSettings(p: AgentProps): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (p.instructions !== undefined) out['agentInstructions'] = p.instructions;
  if (p.model !== undefined) {
    const size = AGENT_MODEL_SIZES[p.model];
    // A built-in size, a platform model name (SMALL_INSTRUCTION_FOLLOWING...), or a catalog slug.
    // A {{variable}} stays in `model`: the platform resolves it per stage, then maps the size.
    if (size) out['model'] = size;
    else if (/^[A-Z][A-Z0-9_]+$/.test(p.model) || p.model.includes('{{')) out['model'] = p.model;
    else out['customModel'] = { modelId: p.model };
  }
  if (p.memory !== undefined) out['memory'] = p.memory;
  if (p.greeting !== undefined) out['greeting'] = p.greeting;
  if (p.voice !== undefined) out['voice'] = p.voice;
  if (p.maxIterations !== undefined) out['maxIterations'] = p.maxIterations;
  // The platform picks MCP or SEARCH itself for an agent bound to a server or a table.
  if (Object.keys(out).length && p.mcpServer === undefined && p.table === undefined) out['agentType'] = 'SIMPLE';
  return out;
}

export class Agent extends Resource {
  readonly kind = 'Agent' as const;
  readonly props: AgentProps;
  /** The firewall config as the manifest has it; undefined when the project doesn't manage it. */
  readonly firewall: Record<string, unknown> | undefined;
  constructor(project: Project, logicalId: string, props: AgentProps = {}) {
    super(project, logicalId);
    if (props.maxIterations !== undefined && !(Number.isInteger(props.maxIterations) && props.maxIterations >= 1)) {
      throw new Error(`Agent ${logicalId}: maxIterations must be a whole number, at least 1.`);
    }
    if ('firewallPolicy' in props) throw new Error(`Agent ${logicalId}: ${FIREWALL_POLICY_GONE}`);
    this.firewall = props.firewall === undefined ? undefined : firewallConfig(`Agent ${logicalId}`, props.firewall, false);
    this.props = props;
  }

  /** The agent's settings as deployed: the shorthand, then `agent` on top. */
  settings(): Record<string, unknown> | undefined {
    const short = shorthandSettings(this.props);
    const passthrough = this.props.agent ?? {};
    // A passthrough key wins, aliases included: `instructions` replaces the short form's agentInstructions.
    for (const keys of AGENT_ALIASES) if (keys.some((k) => k in passthrough)) for (const k of keys) delete short[k];
    const merged = { ...short, ...passthrough };
    return Object.keys(merged).length ? merged : undefined;
  }

  override dependencies(): string[] {
    const named = firewallReferences(this.firewall);
    return [
      ...(this.props.tools ?? []).map((t) => refId(agentTool(t).tool)!),
      ...[this.props.mcpServer, this.props.table].map(refId).filter((x): x is string => !!x),
      ...named.tools,
      ...named.mcpServers,
    ];
  }
}

export interface ManagerProps {
  /** The display name. Default the logicalId. */
  name?: string;
  /** How the manager picks an agent. */
  instructions?: string;
  /** Other manager settings, passed through as-is. A key set here wins. */
  manager?: Record<string, unknown>;
  /** The agents it hands requests to (at least one). */
  agents: Ref<Agent>[];
}

/** A manager: one entry point that hands each request to the right one of its agents. */
export class Manager extends Resource {
  readonly kind = 'Manager' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: ManagerProps,
  ) {
    super(project, logicalId);
    if (!props?.agents?.length) throw new Error(`Manager ${logicalId} needs at least one agent.`);
  }

  /**
   * The manager as deployed: its name and type, then the settings, then its agents. The manager's own `agents` list is
   * what attaches them (each agentId is swapped for the real id at deploy); agentRefs only orders the deploy.
   */
  settings(): Record<string, unknown> {
    const p = this.props;
    const out: Record<string, unknown> = {
      name: p.name ?? this.logicalId,
      managerType: 'SIMPLE',
      ...(p.instructions !== undefined ? { instructions: p.instructions } : {}),
      ...(p.manager ?? {}),
    };
    if (!('agents' in out)) out['agents'] = (refIds(p.agents) ?? []).map((agentId) => ({ agentId }));
    return out;
  }

  override dependencies(): string[] {
    return refIds(this.props.agents) ?? [];
  }
}

// ---------------------------------------------------------------- Automation

export type TriggerAction =
  | { tool: Ref<Tool>; config?: Record<string, unknown> }
  | { agent: Ref<Agent>; config?: Record<string, unknown> }
  | { manager: Ref<Manager>; config?: Record<string, unknown> }
  | { updateDb: Record<string, unknown> };

export interface TriggerProps {
  name?: string;
  description?: string;
  table: Ref<Table>;
  /** When it fires, for example `ROW_INSERTED` or `ROW_UPDATED`. Needed unless `condition` is given. */
  type?: string;
  /** The full condition, for example `{ event: 'UPDATE', columns: ['status'] }`, instead of `type`. */
  condition?: Record<string, unknown>;
  action: TriggerAction;
  enabled?: boolean;
  priority?: number;
}

export class Trigger extends Resource {
  readonly kind = 'Trigger' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: TriggerProps,
  ) {
    super(project, logicalId);
    if (!props?.table) throw new Error(`Trigger ${logicalId} needs a table.`);
    if (!props.type && !props.condition) throw new Error(`Trigger ${logicalId} needs a type, for example ROW_INSERTED, or a condition.`);
    const a = props.action as Record<string, unknown> | undefined;
    const actions = a ? ['tool', 'agent', 'manager', 'updateDb'].filter((k) => a[k] !== undefined) : [];
    if (actions.length !== 1) throw new Error(`Trigger ${logicalId} needs one action: tool, agent, manager or updateDb.`);
  }
  override dependencies(): string[] {
    const a = this.props.action;
    const target = 'tool' in a ? a.tool : 'agent' in a ? a.agent : 'manager' in a ? a.manager : undefined;
    return [refId(this.props.table)!, ...(target ? [refId(target)!] : [])];
  }
}

export class ScheduledEvent extends Resource {
  readonly kind = 'ScheduledEvent' as const;
  constructor(
    project: Project,
    logicalId: string,
    /** `config` holds the schedule (for example `{ cron: '0 9 * * MON', timeZone: 'UTC' }`). */
    readonly props: { target: Ref<Tool | Agent | Manager>; config: Record<string, unknown> },
  ) {
    super(project, logicalId);
    if (!props?.target) throw new Error(`ScheduledEvent ${logicalId} needs a target: a tool, agent or manager.`);
    if (!props.config || !Object.keys(props.config).length) throw new Error(`ScheduledEvent ${logicalId} needs a schedule, for example config: { cron: '0 9 * * MON' }.`);
  }
  override dependencies(): string[] {
    return [refId(this.props.target)!];
  }
}

export class Webhook extends Resource {
  readonly kind = 'Webhook' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: { target: Ref<Tool | Agent | Manager | Table>; config?: Record<string, unknown> },
  ) {
    super(project, logicalId);
    if (!props?.target) throw new Error(`Webhook ${logicalId} needs a target: a tool, agent, manager or table.`);
  }
  override dependencies(): string[] {
    return [refId(this.props.target)!];
  }
}

export class McpServer extends Resource {
  readonly kind = 'McpServer' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: {
      name?: string;
      description?: string;
      url: string;
      authType?: 'NONE' | 'API_KEY' | 'BEARER_TOKEN' | 'BASIC_AUTH' | 'CUSTOM_HEADERS';
      transportType?: 'HTTP_SSE' | 'STDIO';
      authSecret?: Ref<SecretRef>;
    },
  ) {
    super(project, logicalId);
    if (!props?.url) throw new Error(`McpServer ${logicalId} needs a url.`);
    // A stage variable (`{{mcpUrl}}`) is filled in at deploy, so only a literal address is checked here.
    if (!props.url.startsWith('{{') && !/^https?:\/\//.test(props.url)) throw new Error(`McpServer ${logicalId}: url must start with https:// or http://. Got: ${props.url}`);
  }
  override dependencies(): string[] {
    return this.props.authSecret ? [refId(this.props.authSecret)!] : [];
  }
}

export interface ExternalConnectorProps {
  /** The kind of connection, for example `GMAIL`, `OUTLOOK`, `SLACK` or `HUBSPOT`. */
  connectorType: string;
  /** The connection's name in the tenant, when the company has more than one of this type. */
  connectorName?: string;
}

/**
 * A connection the company already has, such as a mailbox or a CRM, for tools to use with `connectors`. A deploy never
 * creates one or touches its sign-in: it links to the tenant's connection of this type (and name, when you give one).
 *
 *   const inbox = new ExternalConnector(project, 'Inbox', { connectorType: 'GMAIL', connectorName: 'Support inbox' });
 *   new Tool(project, 'ReadMail', { source: 'tools/read-mail.as', connectors: [inbox] });
 */
export class ExternalConnector extends Resource {
  readonly kind = 'ExternalConnector' as const;
  readonly props: ExternalConnectorProps;
  constructor(project: Project, logicalId: string, props: ExternalConnectorProps) {
    super(project, logicalId);
    if (!props?.connectorType) throw new Error(`ExternalConnector ${logicalId} needs a connectorType, such as GMAIL.`);
    const type = String(props.connectorType).trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*$/.test(type)) {
      throw new Error(`ExternalConnector ${logicalId}: "${props.connectorType}" is not a connector type, such as GMAIL or SLACK.`);
    }
    this.props = { ...props, connectorType: type };
  }
}

// ---------------------------------------------------------------- Apps and phone

/**
 * Who may open an app. `publicSlug` is required for every mode but `COMPANY_MEMBERS`. `AUTH_CODE` can't be set here,
 * because the access code would be in the project: turn it on in the app's settings and leave `auth` out.
 */
export type AppAuth = Omit<ManifestV2_appAuth, 'mode'> & { mode: 'COMPANY_MEMBERS' | 'PUBLIC' | 'CUSTOM_AUTH' | 'TOKEN' };

const APP_AUTH_MODES = ['COMPANY_MEMBERS', 'PUBLIC', 'CUSTOM_AUTH', 'TOKEN'];
const APP_AUTH_PROVIDERS = ['PASSWORD', 'GOOGLE', 'MICROSOFT'];
const APP_AUTH_KEYS = new Set(['mode', 'publicSlug', 'authTableName', 'requireEmailVerification', 'enabledProviders', 'sessionDurationHours']);

/** An app's `auth` as the deploy API takes it, refused here if a deploy couldn't apply it. */
function appAuth(logicalId: string, auth: AppAuth): AppAuth {
  const unknown = Object.keys(auth).filter((k) => !APP_AUTH_KEYS.has(k)).sort();
  if (unknown.length) throw new Error(`App ${logicalId}: auth has unknown settings ${unknown.join(', ')}.`);
  const mode = String(auth.mode ?? '').trim().toUpperCase();
  if (mode === 'AUTH_CODE') {
    throw new Error(
      `App ${logicalId}: a deploy can't turn on AUTH_CODE, because the access code would be in the project. Turn it on in the app's settings and leave auth out of this app.`,
    );
  }
  if (!APP_AUTH_MODES.includes(mode)) throw new Error(`App ${logicalId}: auth mode must be one of ${APP_AUTH_MODES.join(', ')}.`);
  if (mode !== 'COMPANY_MEMBERS' && !auth.publicSlug?.trim()) throw new Error(`App ${logicalId}: auth publicSlug is required for ${mode}.`);
  const providers = auth.enabledProviders?.map((p) => String(p).trim().toUpperCase());
  if (providers?.some((p) => !APP_AUTH_PROVIDERS.includes(p))) {
    throw new Error(`App ${logicalId}: auth enabledProviders can name ${APP_AUTH_PROVIDERS.join(', ')}.`);
  }
  return { ...auth, mode: mode as AppAuth['mode'], ...(providers ? { enabledProviders: providers as AppAuth['enabledProviders'] } : {}) };
}

export interface AppProps {
  name?: string;
  description?: string;
  /** The app's source folder, for example `apps/portal`. Its source is uploaded and Autessa builds it on publish. */
  dir: string;
  /** The file served as the app's page, one of its files. Default `index.html`. */
  entry?: string;
  /** For plain static sites: build here with `npm run build` and upload this folder inside `dir` as it is. */
  outDir?: string;
  /** Publish the pushed files, so visitors get them (default true), or `false` to only push them and publish from Autessa later. */
  publish?: boolean;
  /** Whether a deploy deletes the app's files no longer in its folder. The platform does unless this is `false`. */
  deleteMissingFiles?: boolean;
  /** The company's own address for the app. Needs an `auth.mode` other than `COMPANY_MEMBERS`. */
  customDomain?: string;
  /** Who may open the app, for example `{ mode: 'PUBLIC', publicSlug: 'orders' }`. Leave it out to keep the app's settings as they are. */
  auth?: AppAuth;
  definition?: Record<string, unknown>;
  /** Deploy order only: the app is deployed after these. Not a grant; see `grants`. */
  agents?: Ref<Agent>[];
  /** Deploy order only: the app is deployed after these. Not a grant; see `grants`. */
  tools?: Ref<Tool>[];
  /** Deploy order only: the app is deployed after these. Not a grant; see `grants`. */
  tables?: Ref<Table | AnalyticsTable>[];
  /**
   * What the app's visitors may reach, applied on every deploy. Leave it out to keep the app's
   * grants as they are. Not for `COMPANY_MEMBERS` apps, which act as each viewer.
   */
  grants?: AppGrants;
  /**
   * What the app's code does for the people using it, declared on every deploy as the app's settings do. A company
   * Admin still approves each one there; a deploy never does. Dropping one withdraws the declaration. Leave it out to
   * keep the app's declarations as they are.
   */
  capabilities?: AppCapability[];
}

/** Something an app's code does for the people using it, declared for a company Admin to approve. */
export type AppCapability = ManifestV2_appCapability;

/**
 * Every app capability. PERSONAL_CONNECTIONS: connect the person's own accounts (needs no approval). CONNECTORS:
 * manage connectors. CONTENT: build and publish tools and agents. AUTOMATIONS: set up automations. SHARING: share or
 * transfer ownership. MEMBERS: invite or remove company members. TEAM_MEMBERS: add or remove team members.
 * CREDENTIALS: manage API keys and Secrets. APPS: build and publish apps. PHONE: manage phone numbers.
 */
export const APP_CAPABILITIES: readonly AppCapability[] = ['PERSONAL_CONNECTIONS', 'CONNECTORS', 'CONTENT', 'AUTOMATIONS', 'SHARING', 'MEMBERS', 'TEAM_MEMBERS', 'CREDENTIALS', 'APPS', 'PHONE'];

export type AppTableOperation = 'READ' | 'WRITE' | 'DELETE';

/** A hosted app's grants: the tools, agents, managers and tables its visitors may reach. */
export interface AppGrants {
  tools?: Ref<Tool>[];
  agents?: Ref<Agent>[];
  managers?: Ref<Manager>[];
  tables?: Array<{ table: Ref<Table | AnalyticsTable>; operations: AppTableOperation[] }>;
}

const APP_TABLE_OPERATIONS: readonly string[] = ['READ', 'WRITE', 'DELETE'];

/** The grants in the manifest shape: logicalIds only. */
export function appGrantsManifest(g: AppGrants): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (g.tools) out['tools'] = refIds(g.tools);
  if (g.agents) out['agents'] = refIds(g.agents);
  if (g.managers) out['managers'] = refIds(g.managers);
  if (g.tables) out['tables'] = g.tables.map((t) => ({ table: refId(t.table)!, operations: [...t.operations] }));
  return out;
}

function checkAppGrants(logicalId: string, g: AppGrants): void {
  const known = ['tools', 'agents', 'managers', 'tables'];
  const extra = Object.keys(g).find((k) => !known.includes(k));
  if (extra) throw new Error(`App ${logicalId}: grants has no "${extra}". It takes ${known.join(', ')}.`);
  for (const t of g.tables ?? []) {
    if (!t?.table) throw new Error(`App ${logicalId}: every grants.tables entry needs a table.`);
    if (!Array.isArray(t.operations) || !t.operations.length) throw new Error(`App ${logicalId}: grants.tables entry ${refId(t.table)} needs operations (READ, WRITE or DELETE).`);
    const bad = t.operations.find((o) => !APP_TABLE_OPERATIONS.includes(o));
    if (bad) throw new Error(`App ${logicalId}: "${bad}" is not a table operation. Use READ, WRITE or DELETE.`);
  }
}

export class App extends Resource {
  readonly kind = 'App' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: AppProps,
  ) {
    super(project, logicalId);
    if (props.auth) this.props = { ...props, auth: appAuth(logicalId, props.auth) };
    if (props.customDomain && this.props.auth?.mode === 'COMPANY_MEMBERS') {
      throw new Error(`App ${logicalId}: a custom domain needs an auth mode other than COMPANY_MEMBERS.`);
    }
    if (props.grants) {
      checkAppGrants(logicalId, props.grants);
      if (this.props.auth?.mode === 'COMPANY_MEMBERS') {
        throw new Error(`App ${logicalId}: a COMPANY_MEMBERS app acts as each viewer, so grants don't apply. Remove grants, or use another auth mode.`);
      }
    }
  }
  override dependencies(): string[] {
    const g = this.props.grants;
    return [
      ...(refIds(this.props.agents) ?? []), ...(refIds(this.props.tools) ?? []), ...(refIds(this.props.tables) ?? []),
      ...(refIds(g?.tools) ?? []), ...(refIds(g?.agents) ?? []), ...(refIds(g?.managers) ?? []), ...(g?.tables ?? []).map((t) => refId(t.table)!),
    ];
  }
}

/** What number to bind when no explicit number is given. */
export interface PhoneNumberRequirement {
  /** ISO country. Default `US`. */
  country?: string;
  /** Three-digit area code, for example `206`. */
  areaCode?: string;
  capabilities?: Array<'VOICE' | 'SMS'>;
}

/** Your own agent over a websocket. `authSecret` names a SecretRef sent as the first message's `auth`. */
export type PhoneExternalAgent = Omit<ExternalAgentRouting, 'authSecretName' | 'firewallId' | 'firewall'> & {
  /** Whose firewall config checks the calls: an `ExternalAgent` of this project, or the `firewallId` of another one in the company. */
  firewallId?: ExternalAgent | string;
  /** An Autessa Secret by name. */
  authSecretName?: string;
  /** A SecretRef in this project (written as `authSecretRef`). */
  authSecret?: Ref<SecretRef>;
};

export interface PhoneNumberProps {
  /** An existing company number in E.164 (`+12065550100`)... */
  number?: string;
  /** ...or what number to bind: an unrouted company number that meets it, or (only when the stage sets `allowPhonePurchase: true` and deploy runs with `allowPurchase`) a new one. */
  requirement?: PhoneNumberRequirement;
  /** Send calls to an Autessa agent, or to your own agent over a websocket. */
  routing?: { agent: Ref<Agent> } | { externalAgent: PhoneExternalAgent };
  voice?: string;
  greeting?: string;
}

const E164 = /^\+[1-9][0-9]{1,14}$/;

/**
 * A company phone number to bind and route. Deploy binds an existing number and buys one only
 * when allowed (a purchase shows as `WILL PURCHASE` in the diff). It never releases a number.
 */
export class PhoneNumber extends Resource {
  readonly kind = 'PhoneNumber' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: PhoneNumberProps,
  ) {
    super(project, logicalId);
    if (!props?.number === !props?.requirement) throw new Error(`PhoneNumber ${logicalId} needs exactly one of number or requirement.`);
    if (props.number && !E164.test(props.number)) throw new Error(`PhoneNumber ${logicalId}: "${props.number}" is not an E.164 number (like +12065550100).`);
    if (props.requirement?.areaCode && !/^[2-9][0-9]{2}$/.test(props.requirement.areaCode)) {
      throw new Error(`PhoneNumber ${logicalId}: areaCode "${props.requirement.areaCode}" must be three digits, not starting with 0 or 1.`);
    }
    const ext = props.routing && 'externalAgent' in props.routing ? props.routing.externalAgent : undefined;
    if (ext && ext.authSecret && ext.authSecretName) throw new Error(`PhoneNumber ${logicalId}: use authSecret or authSecretName, not both.`);
    if (ext && (ext as { firewall?: unknown }).firewall) {
      throw new Error(`PhoneNumber ${logicalId}: firewall is gone. Set firewallId instead: the ExternalAgent whose firewall config checks the calls.`);
    }
  }
  override dependencies(): string[] {
    const r = this.props.routing;
    if (!r) return [];
    if ('agent' in r) return [refId(r.agent)!];
    const { authSecret, firewallId } = r.externalAgent;
    return [...(authSecret ? [refId(authSecret)!] : []), ...(firewallId instanceof ExternalAgent ? [firewallId.logicalId] : [])];
  }
}

export interface AppKeyProps {
  name?: string;
  /** The SEALED Secret the deploy puts the key in. */
  secretName: string;
  /** The hosts the sealed key may be sent to. */
  allowedHosts: string[];
  /** The tools that may use the sealed key. */
  boundTools: Ref<Tool>[];
  /** What the key may reach, and nothing else. */
  scopes: Array<{ ref: Ref<Table | AnalyticsTable>; operations?: Array<'READ' | 'WRITE' | 'DELETE'> }>;
  rateLimitPerMinute?: number;
  rateLimitPerDay?: number;
  /** Change this to make a new key. */
  rotation?: string;
}

/** A scoped app or site key. A deploy makes it as the admin deploying and seals it in a Secret; nobody sees the value. */
export class AppKey extends Resource {
  readonly kind = 'AppKey' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: AppKeyProps,
  ) {
    super(project, logicalId);
    if (!props?.secretName) throw new Error(`AppKey ${logicalId} needs a secretName.`);
    if (!props.allowedHosts?.length) throw new Error(`AppKey ${logicalId} needs allowedHosts.`);
    if (!props.boundTools?.length) throw new Error(`AppKey ${logicalId} needs boundTools.`);
    if (!props.scopes?.length) throw new Error(`AppKey ${logicalId} needs scopes.`);
  }
  override dependencies(): string[] {
    return [...(refIds(this.props.boundTools) ?? []), ...this.props.scopes.map((s) => refId(s.ref)!)];
  }
}

export interface WorkQueueProps {
  /** Default the logicalId. */
  name?: string;
  description?: string;
  /** `WORKER` (default) for long work, `LAMBDA` for short work. It can't change once the queue exists. */
  runtime?: 'WORKER' | 'LAMBDA';
  /** Items at once to start with; left out means no limit. Once someone changes it in the tenant, their value stays. */
  maxConcurrency?: number;
  maxAttempts?: number;
  /** Time limit for each try of an item. */
  timeoutSeconds?: number;
  /** Stage names. An earlier stage's items run first. */
  stages?: string[];
  /** Hold the queue while a deploy changes the project, and until its upgrade steps are done. */
  pauseForUpgrades?: boolean;
  /**
   * An item queued before a deploy that changed an agent or tool it names (or before a release marked "breaks queued work")
   * completes without running, with the result `{ skipped: 'STALE_AFTER_UPGRADE' }`. The project queues it again.
   */
  staleAfterUpgrade?: boolean;
  /**
   * Default true: while the project has a required update or a required upgrade step still to run, new work is refused
   * (HTTP 409, code `APP_UPDATE_REQUIRED`). Work queued by items already running still goes on.
   */
  refuseWhileUpdateRequired?: boolean;
  /**
   * Which workers take its items: `INTAKE` only takes new files in, `MODEL_CALLS` is for items that are one AI model call
   * each, `STANDARD` is everything else. The first two need bulk processing, which Autessa turns on for a company.
   */
  workers?: 'STANDARD' | 'INTAKE' | 'MODEL_CALLS';
}

/** A work queue. Tools and apps name it with `queue.idRef`. */
export class WorkQueue extends Resource {
  readonly kind = 'WorkQueue' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: WorkQueueProps = {},
  ) {
    super(project, logicalId);
    for (const k of ['maxConcurrency', 'maxAttempts', 'timeoutSeconds'] as const) {
      const v = props[k];
      if (v !== undefined && (!Number.isInteger(v) || v < 1)) throw new Error(`WorkQueue ${logicalId}: ${k} must be a whole number, 1 or more.`);
    }
  }
}

/**
 * What a deploy does to a column of a row that is already there:
 * - `OFFER` (default): the tenant is offered each new version and accepts, declines or merges it.
 * - `UPDATE_UNLESS_EDITED`: follows the project until the tenant edits it.
 * - `REPLACE`: always the project's value.
 * - `ADD`: set when the row is added, then never touched.
 */
export type ContentPolicy = 'OFFER' | 'UPDATE_UNLESS_EDITED' | 'REPLACE' | 'ADD';
const CONTENT_POLICIES: readonly string[] = ['OFFER', 'UPDATE_UNLESS_EDITED', 'REPLACE', 'ADD'];

export interface ContentProps {
  table: Ref<Table>;
  /** The `SHORT_TEXT` column that names each row for good, like a prompt's key. */
  key: string;
  /** For every column without its own policy. Default `OFFER`. */
  policy?: ContentPolicy;
  /** A column's own policy, where it differs. */
  columns?: Record<string, ContentPolicy>;
  /** Path to a JSON file with the list of rows, relative to the project. Use it for text that contains `{{...}}`. */
  source?: string;
  /** The rows, instead of `source`. */
  rows?: Array<Record<string, unknown>>;
  /**
   * Values written instead of the shipped ones when a deploy adds a row to a tenant that already has this content, such
   * as `{ enabled: false, review_state: 'NEW' }` so a new rule arrives switched off. A first deploy writes the shipped
   * values. A column the rows also have takes policy `ADD`; one only named here needs no policy.
   */
  whenAddedLater?: Record<string, unknown>;
}

/**
 * Rows the project ships into one of its tables, such as prompts or rules the tenant may edit. A deploy adds a row once,
 * never deletes one, and never brings back one the tenant deleted.
 */
export class Content extends Resource {
  readonly kind = 'Content' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: ContentProps,
  ) {
    super(project, logicalId);
    if (!props?.table) throw new Error(`Content ${logicalId} needs a table.`);
    if (!props.key) throw new Error(`Content ${logicalId} needs key, the column that names each row.`);
    if (!props.source === !props.rows) throw new Error(`Content ${logicalId} needs exactly one of source or rows.`);
    for (const policy of [props.policy, ...Object.values(props.columns ?? {})]) {
      if (policy !== undefined && !CONTENT_POLICIES.includes(policy)) throw new Error(`Content ${logicalId}: "${policy}" is not a policy. Use ${CONTENT_POLICIES.join(', ')}.`);
    }
    if (props.columns && props.key in props.columns) throw new Error(`Content ${logicalId}: the key column "${props.key}" never changes, so it takes no policy.`);
    contentWhenAddedLater(`Content ${logicalId}`, props);
  }
  override dependencies(): string[] {
    return [refId(this.props.table)!];
  }
}

/**
 * The checks a deploy makes on `whenAddedLater`: an object, not the key, and every column the rows also have takes policy
 * ADD. Rows in a `source` file aren't read here; the deploy preview checks those.
 */
function contentWhenAddedLater(where: string, props: ContentProps): void {
  const later = props.whenAddedLater;
  if (later === undefined) return;
  if (later === null || typeof later !== 'object' || Array.isArray(later)) throw new Error(`${where}: whenAddedLater is an object, column to value.`);
  const shipped = new Set((props.rows ?? []).flatMap((r) => Object.keys(r)));
  for (const column of Object.keys(later)) {
    if (column === props.key) throw new Error(`${where}: whenAddedLater can't set the key column "${props.key}"; it never changes.`);
    const policy = props.columns?.[column] ?? props.policy ?? 'OFFER';
    if (shipped.has(column) && policy !== 'ADD') {
      throw new Error(`${where}: whenAddedLater sets "${column}", whose policy is ${policy}. A column the rows also have takes policy ADD.`);
    }
  }
}

export interface UpgradeStepProps {
  /** The tool that does the work. */
  tool: Ref<Tool>;
  description?: string;
  /** Let queues marked `pauseForUpgrades` run while this step does. */
  background?: boolean;
  /** Also run where the project is deployed for the first time. */
  newTenants?: boolean;
  /**
   * The project's queues take no new work until this step is done. A step that fails shows in the app's update status, and
   * a company admin's Update tries it again.
   */
  required?: boolean;
}

/**
 * A change to a tenant's existing data that a release needs once, such as filling a new column. Steps run after the
 * deploy, in the order you declare them, once per tenant.
 *
 * The tool gets `{ stepId, cursor }` (`cursor` is `''` at first) and does one page. It returns
 * `{ done: true }` when nothing is left, otherwise `{ cursor }` to continue from; `processed` and `total` show progress.
 * A page can run twice, so make it safe to repeat. A step that ran never runs again: give the next change a new logical id.
 */
export class UpgradeStep extends Resource {
  readonly kind = 'UpgradeStep' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: UpgradeStepProps,
  ) {
    super(project, logicalId);
    if (!props?.tool) throw new Error(`UpgradeStep ${logicalId} needs a tool.`);
  }
  override dependencies(): string[] {
    return [refId(this.props.tool)!];
  }
}

// ---------------------------------------------------------------- External agents and company-wide settings

export interface ExternalAgentProps {
  /** Its name in Autessa. Default the logicalId. An Autessa agent of the company can't have the same one. */
  name?: string;
  /** Its firewall config. Left out, every setting has its default: it only records. */
  firewall?: AgentFirewall;
}

/**
 * An agent that runs in your own app, with its firewall config. Autessa makes its `firewallId` the first time it is deployed, and it
 * stays the same after that, also when you rename the agent here. Your app sends it with every check.
 *
 *   const voiceBot = new ExternalAgent(project, 'VoiceBot', { name: 'Voice bot', firewall: { userInputs: { promptInjection: 'BLOCK' } } });
 *   new PhoneNumber(project, 'MainLine', { number: '+12065550100', routing: { externalAgent: { url, mode: 'AUDIO', firewallId: voiceBot } } });
 *
 * In a tool or an app's files, write `{{ref:VoiceBot}}` where you need the `firewallId`. Taken out of the project, a deploy with prune
 * deletes it: checks with its `firewallId` are refused, and calls to phone numbers connected to it come through unchecked.
 */
export class ExternalAgent extends Resource {
  readonly kind = 'ExternalAgent' as const;
  /** The firewall config as the manifest has it. */
  readonly firewall: Record<string, unknown>;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: ExternalAgentProps = {},
  ) {
    super(project, logicalId);
    if ('firewallId' in props) throw new Error(`ExternalAgent ${logicalId}: Autessa makes the firewallId. Use {{ref:${logicalId}}} where you need it.`);
    if (props.name !== undefined && (!props.name.trim() || props.name.length > 120)) throw new Error(`ExternalAgent ${logicalId}: name must be 1 to 120 characters.`);
    this.firewall = firewallConfig(`ExternalAgent ${logicalId}`, props.firewall ?? {}, true);
  }

  /** What the deploy fills in with the agent's `firewallId`: `{{ref:<logicalId>}}`. */
  get firewallId(): string {
    return this.idRef;
  }

  override dependencies(): string[] {
    return [];
  }
}

/** The people in `duressWord.alsoAlert` are named by email. */
export type CompanyFirewallSettingsProps = Settings<ManifestV2_companyFirewallSettings>;

/**
 * The Company Firewall Settings: how people verify who they are, for every agent in the company. One per project, and only a
 * company admin can deploy them. A setting that isn't here has its default. A passphrase itself is never here: add it in Autessa, and give
 * its name in `passphrase`. An agent leaves out a way that doesn't fit it with `verification.skipMethods` in its `firewall`.
 *
 *   new CompanyFirewallSettings(project, 'Security', { wordOfTheDay: { status: 'ON', timeZone: 'America/New_York' }, methods: ['AUTHENTICATOR_CODE', 'WORD_OF_THE_DAY'] });
 *
 * Taken out of the project, a deploy with prune puts every setting back to its default, unless the company had them before the project.
 */
export class CompanyFirewallSettings extends Resource {
  readonly kind = 'CompanyFirewallSettings' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: CompanyFirewallSettingsProps,
  ) {
    super(project, logicalId);
    refuse(`CompanyFirewallSettings ${logicalId}: `, companyFirewallProblems(props));
    const other = project.resources.find((r) => r.kind === this.kind && r !== this);
    if (other) throw new Error(`CompanyFirewallSettings ${logicalId}: the project has them already, as ${other.logicalId}. A company has one set of them.`);
  }
}

/** @deprecated Gone: each agent has its own firewall config, `firewall` on the `Agent`. Making one throws. */
export class FirewallPolicy {
  constructor(..._args: unknown[]) {
    throw new Error(FIREWALL_POLICY_GONE);
  }
}

// ---------------------------------------------------------------- Large tables and background work

/** A whole number from `least` to `most`, or not set. */
function whole(where: string, props: object, field: string, least: number, most: number): void {
  const v = (props as Record<string, unknown>)[field];
  if (v !== undefined && (!Number.isInteger(v) || (v as number) < least || (v as number) > most)) {
    throw new Error(`${where}: ${field} must be a whole number from ${least} to ${most}.`);
  }
}

export interface LiveCountProps {
  table: Ref<Table>;
  /**
   * Up to 12 columns to count by, first the one most questions name one value of. `only` tells apart just not set, empty
   * and those values: use it for a column with a different value on every row.
   */
  columns: Array<string | { column: string; only: string[] }>;
}

/** Counts of a table's rows, kept current as rows change, so counting millions of rows is quick. At most 10 per table. */
export class LiveCount extends Resource {
  readonly kind = 'LiveCount' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: LiveCountProps,
  ) {
    super(project, logicalId);
    if (!props?.table) throw new Error(`LiveCount ${logicalId} needs a table.`);
    if (!props.columns?.length || props.columns.length > 12) throw new Error(`LiveCount ${logicalId} needs 1 to 12 columns.`);
  }
  override dependencies(): string[] {
    return [refId(this.props.table)!];
  }
}

export interface ChangeLogProps {
  table: Ref<Table>;
  columns: string[];
}

/**
 * Keeps every change to these columns: the old and new value, who and when. Entries can't be edited or deleted. One per
 * table. A masked column's changes are kept without its value.
 */
export class ChangeLog extends Resource {
  readonly kind = 'ChangeLog' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: ChangeLogProps,
  ) {
    super(project, logicalId);
    if (!props?.table) throw new Error(`ChangeLog ${logicalId} needs a table.`);
    if (!props.columns?.length) throw new Error(`ChangeLog ${logicalId} needs columns.`);
  }
  override dependencies(): string[] {
    return [refId(this.props.table)!];
  }
}

export interface ArchiveProps {
  /** What is copied: an append-only table, or a change log. */
  source: { table: Ref<Table> } | { changeLog: Ref<ChangeLog> };
  /**
   * Where it is copied: an analytics table partitioned by DAY of `created_at` (a table: with `id`, `created_at` and some of the
   * table's columns) or of `at` (a change log: with `entry_id`, `at` and any of `tx`, `row_id`, `op`, `before`, `after`, `actor`).
   */
  analyticsTable: Ref<AnalyticsTable>;
  /** The only one: each day is archived whole. */
  partitionBy?: 'day';
  /** Days kept queryable in the analytics table. */
  hotDays: number;
  /** Years each older day is kept in the archive (1 to 99). */
  archiveYears: number;
  /** GOVERNANCE (the default), COMPLIANCE (nobody can delete early, or weaken it) or NONE. */
  lock?: 'GOVERNANCE' | 'COMPLIANCE' | 'NONE';
}

/**
 * Copies a table (append-only) or a change log into an analytics table as rows are added, once each, then keeps `hotDays` days
 * queryable and archives each older day for `archiveYears` years under `lock`. A masked column is never copied. One per analytics
 * table.
 */
export class Archive extends Resource {
  readonly kind = 'Archive' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: ArchiveProps,
  ) {
    super(project, logicalId);
    const fail = (why: string): never => {
      throw new Error(`Archive ${logicalId} ${why}`);
    };
    const source = props?.source as { table?: Ref<Table>; changeLog?: Ref<ChangeLog> } | undefined;
    if (!source || !source.table === !source.changeLog) fail('needs a source: a table or a changeLog, not both.');
    if (!props.analyticsTable) fail('needs an analyticsTable.');
    if (props.partitionBy !== undefined && props.partitionBy !== 'day') fail('is partitioned by day.');
    if (!Number.isInteger(props.hotDays) || props.hotDays < 1) fail('needs hotDays, a whole number of 1 or more.');
    if (!Number.isInteger(props.archiveYears) || props.archiveYears < 1 || props.archiveYears > 99) fail('needs archiveYears, from 1 to 99.');
    if (props.hotDays + Math.ceil(365.25 * props.archiveYears) > 36500) fail('keeps at most 36500 days in all.');
    if (props.lock !== undefined && !['GOVERNANCE', 'COMPLIANCE', 'NONE'].includes(props.lock)) fail('has lock GOVERNANCE, COMPLIANCE or NONE.');
  }
  override dependencies(): string[] {
    const source = this.props.source as { table?: Ref<Table>; changeLog?: Ref<ChangeLog> };
    return [refId(source.table ?? source.changeLog)!, refId(this.props.analyticsTable)!];
  }
}

export interface BucketFeedProps {
  /** Each new file is put here once. */
  queue: Ref<WorkQueue>;
  /** Handles one file. */
  tool: Ref<Tool>;
  /** The queue stage its items get. */
  stage?: string;
  /** Tools whose scripts may read, tag and write files. The handling tool always may. */
  fileTools?: Array<Ref<Tool>>;
  /** Tools whose scripts may add, change, test and stop bucket connections. */
  connectionTools?: Array<Ref<Tool>>;
  /** How often a watched bucket is checked. Default 5. */
  checkEveryMinutes?: number;
  /** How often all of a watched bucket is read again. Default 24. */
  fullCheckEveryHours?: number;
  maxAttempts?: number;
  timeoutSeconds?: number;
}

/**
 * What to do with files that arrive in a bucket the company connects. The company adds its buckets in the tenant, through
 * one of `connectionTools`; a deploy never changes them.
 */
export class BucketFeed extends Resource {
  readonly kind = 'BucketFeed' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: BucketFeedProps,
  ) {
    super(project, logicalId);
    if (!props?.queue) throw new Error(`BucketFeed ${logicalId} needs a queue.`);
    if (!props.tool) throw new Error(`BucketFeed ${logicalId} needs a tool.`);
    whole(`BucketFeed ${logicalId}`, props, 'checkEveryMinutes', 1, 1440);
    whole(`BucketFeed ${logicalId}`, props, 'fullCheckEveryHours', 1, 720);
    whole(`BucketFeed ${logicalId}`, props, 'maxAttempts', 1, 100);
    whole(`BucketFeed ${logicalId}`, props, 'timeoutSeconds', 1, 43200);
  }
  override dependencies(): string[] {
    const { queue, tool, fileTools, connectionTools } = this.props;
    return [refId(queue)!, refId(tool)!, ...(refIds(fileTools) ?? []), ...(refIds(connectionTools) ?? [])];
  }
}

export interface CheckProps {
  /** Best a queue of its own, so other work can't hold it up. */
  queue: Ref<WorkQueue>;
  /** Gets `{ event: 'CHECK', check: <logicalId> }`. */
  tool: Ref<Tool>;
  /** 15 seconds to a day. */
  everySeconds: number;
  timeoutSeconds?: number;
}

/**
 * A tool the platform runs again and again, to find and fix what got stuck. Never two runs at once. After failures it runs
 * less often, until one works.
 */
export class Check extends Resource {
  readonly kind = 'Check' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: CheckProps,
  ) {
    super(project, logicalId);
    if (!props?.queue) throw new Error(`Check ${logicalId} needs a queue.`);
    if (!props.tool) throw new Error(`Check ${logicalId} needs a tool.`);
    if (props.everySeconds === undefined) throw new Error(`Check ${logicalId} needs everySeconds.`);
    whole(`Check ${logicalId}`, props, 'everySeconds', 15, 86400);
    whole(`Check ${logicalId}`, props, 'timeoutSeconds', 1, 43200);
  }
  override dependencies(): string[] {
    return [refId(this.props.queue)!, refId(this.props.tool)!];
  }
}

export interface UploadTableProps {
  table: Ref<Table>;
  /** With `tool`: the rows an upload adds go on this queue in the same transaction, so none is ever missed. */
  queue?: Ref<WorkQueue>;
  /** Gets `{ event: 'UPLOADED', uploadTable: <logicalId>, rowIds: [...] }`. It can run twice for a row. */
  tool?: Ref<Tool>;
  priority?: number;
  maxAttempts?: number;
  timeoutSeconds?: number;
  /** A key for this table alone may upload files and do nothing else to it. */
  uploadKeysOnly?: boolean;
  /** Keep its events apart from other tables' events. Needs bulk processing, which Autessa turns on for a company. */
  ownEvents?: boolean;
  /**
   * Upload keys: keys the company makes, rotates and revokes from the project's apps, each able to send files into this
   * table and nothing else. Needs `uploadKeysOnly`. `managedBy` is the project role whose people may make them.
   * `actsAs` is the role the keys act under, and it must be the narrowest role: nobody assigned to it, no members, and
   * only `<table>_WRITE` on this table (one policy at most). The two roles must differ.
   */
  uploadKeys?: { managedBy: Ref<Role>; actsAs: Ref<Role> };
}

/** A table files are uploaded into. Rows that an app or tool adds start the table's triggers as usual. */
export class UploadTable extends Resource {
  readonly kind = 'UploadTable' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: UploadTableProps,
  ) {
    super(project, logicalId);
    if (!props?.table) throw new Error(`UploadTable ${logicalId} needs a table.`);
    if (!props.queue !== !props.tool) throw new Error(`UploadTable ${logicalId} needs both queue and tool, or neither.`);
    if (props.uploadKeys !== undefined) {
      const { managedBy, actsAs } = props.uploadKeys ?? ({} as never);
      if (!props.uploadKeysOnly) throw new Error(`UploadTable ${logicalId}: uploadKeys needs uploadKeysOnly, so its keys can only send files.`);
      if (!managedBy || !actsAs) {
        throw new Error(`UploadTable ${logicalId}: uploadKeys needs managedBy (the project role whose people make the keys) and actsAs (the project role the keys act under).`);
      }
      if (refId(managedBy) === refId(actsAs)) {
        throw new Error(`UploadTable ${logicalId}: uploadKeys needs two roles: the keys can't act under the role of the people who make them.`);
      }
    }
    if (!props.queue && !props.uploadKeysOnly && !props.ownEvents) {
      throw new Error(`UploadTable ${logicalId} sets nothing: give it queue and tool, uploadKeysOnly or ownEvents.`);
    }
    whole(`UploadTable ${logicalId}`, props, 'priority', 0, 1000);
    whole(`UploadTable ${logicalId}`, props, 'maxAttempts', 1, 100);
    whole(`UploadTable ${logicalId}`, props, 'timeoutSeconds', 1, 43200);
  }
  override dependencies(): string[] {
    const { table, queue, tool, uploadKeys } = this.props;
    return [table, queue, tool, uploadKeys?.managedBy, uploadKeys?.actsAs].map((x) => refId(x)).filter((x): x is string => !!x);
  }
}

export interface NotifyTargetProps {
  /** What it is for, shown to whoever sets its address. At most 500 characters. */
  description?: string;
  /** Tools whose scripts may send to it with `notify.send`. */
  senderTools?: Array<Ref<Tool>>;
  /** Tools whose scripts may set, clear and re-key its address (`notify.setUrl`, `clearUrl`, `rotateSecret`). They may send too. */
  adminTools?: Array<Ref<Tool>>;
}

/**
 * A named place the project's scripts send notices to: an outbound webhook, signed and retried until it is delivered. The
 * company sets its https address in the tenant, through a script of one of `adminTools`; a deploy never sets or reads it.
 * Each delivery is signed like Autessa's other webhooks, so the receiver checks it with `verifyWebhook` from `@autessa/core`.
 */
export class NotifyTarget extends Resource {
  readonly kind = 'NotifyTarget' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: NotifyTargetProps = {},
  ) {
    super(project, logicalId);
    const where = `NotifyTarget ${logicalId}`;
    if ((props.description ?? '').trim().length > 500) throw new Error(`${where}: description is at most 500 characters.`);
    for (const field of ['senderTools', 'adminTools'] as const) {
      const ids = refIds(props[field]) ?? [];
      if (ids.length > 50 || new Set(ids).size !== ids.length) throw new Error(`${where}: ${field} is a list of up to 50 project tools, each once.`);
    }
    if (!props.senderTools?.length && !props.adminTools?.length) {
      throw new Error(`${where} needs senderTools, the project tools that send to it, and adminTools, the ones that set its address.`);
    }
  }
  override dependencies(): string[] {
    return [...new Set([...(refIds(this.props.senderTools) ?? []), ...(refIds(this.props.adminTools) ?? [])])];
  }
}

export type MetricUnit = 'COUNT' | 'SECONDS' | 'MILLISECONDS' | 'BYTES' | 'PERCENT' | 'NONE';
const METRIC_UNITS: readonly string[] = ['COUNT', 'SECONDS', 'MILLISECONDS', 'BYTES', 'PERCENT', 'NONE'];
const METRIC_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const METRIC_DIMENSION = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** Dimensions the platform adds to every project metric itself. */
const RESERVED_DIMENSIONS: readonly string[] = ['stage', 'project', 'company', 'pool'];
/** A dimension value an alarm matches: a short code. */
const METRIC_VALUE = /^[A-Za-z0-9_.:/-]{1,64}$/;

export interface MetricProps {
  /** What scripts call it. Default the logicalId. Letters, digits and `_`, starting with a letter, at most 64. */
  name?: string;
  /** Default `COUNT`. */
  unit?: MetricUnit;
  /** `COUNT` (default) is added up, with `metrics.count`. `GAUGE` is set to a value, with `metrics.gauge`: the last in a minute wins. */
  kind?: 'COUNT' | 'GAUGE';
  /**
   * Up to 3 names a script may split it by, such as `['Lane']`. Values are short codes, and a run may use at most 25 values
   * of each. `Stage`, `Project`, `Company` and `Pool` are added by the platform, so they can't be used.
   */
  dimensions?: string[];
  description?: string;
}

/**
 * A number the project's scripts send with `metrics.count(name, dims?, n?)` or `metrics.gauge(name, value)` /
 * `metrics.gauge(name, dims, value)`. It is charted per company and project. Only declared names are kept: a script
 * that sends another name gets `false` and a note in its run's log. At most 50 per project.
 */
export class Metric extends Resource {
  readonly kind = 'Metric' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: MetricProps = {},
  ) {
    super(project, logicalId);
    const where = `Metric ${logicalId}`;
    const name = props.name ?? logicalId;
    if (!METRIC_NAME.test(name)) {
      throw new Error(`${where}: the name "${name}" must start with a letter and have only letters, digits and _ (at most 64).${props.name === undefined ? ' Set name.' : ''}`);
    }
    if (props.unit !== undefined && !METRIC_UNITS.includes(props.unit)) throw new Error(`${where}: unit is one of ${METRIC_UNITS.join(', ')}.`);
    if (props.kind !== undefined && props.kind !== 'COUNT' && props.kind !== 'GAUGE') throw new Error(`${where}: kind is COUNT (added up) or GAUGE (set to a value).`);
    const seen = new Set<string>();
    for (const dim of props.dimensions ?? []) {
      if (!METRIC_DIMENSION.test(dim)) throw new Error(`${where}: the dimension "${dim}" must start with a letter and have only letters, digits and _ (at most 32).`);
      if (RESERVED_DIMENSIONS.includes(dim.toLowerCase())) throw new Error(`${where}: the platform adds the dimension "${dim}" itself.`);
      if (seen.has(dim.toLowerCase())) throw new Error(`${where} lists the dimension "${dim}" twice.`);
      seen.add(dim.toLowerCase());
    }
    if (seen.size > 3) throw new Error(`${where} has ${seen.size} dimensions; at most 3.`);
  }

  /** What scripts call it. */
  get name(): string {
    return this.props.name ?? this.logicalId;
  }
}

export type AlarmComparison = 'GT' | 'GTE' | 'LT' | 'LTE';

export interface AlarmProps {
  /** The project metric it watches: the `Metric`, or its name or logicalId. */
  metric: Metric | string;
  /** Only these values of the metric's dimensions, such as `{ Lane: 'long' }`. Left out: all of them together. */
  dimensions?: Record<string, string>;
  /** `SUM` (default): added up over a period, and no data is 0. `MAX`: the highest value in a period, and no data never breaches. */
  statistic?: 'SUM' | 'MAX';
  threshold: number;
  /** How a period's value compares with `threshold` when it breaches. */
  comparison: AlarmComparison;
  /** How many periods in a row must breach. 1 (default) to 60. */
  periods?: number;
  /** How long a period is: whole minutes, 60 to 86400. Default 300. `periods` x `periodSeconds` is at most one day. */
  periodSeconds?: number;
  description?: string;
}

/**
 * When one of the project's metrics needs a person. It is in ALARM while each of the last `periods` whole periods breaches,
 * and its state shows on the tenant's Deployments page. At most 50 per project.
 */
export class Alarm extends Resource {
  readonly kind = 'Alarm' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: AlarmProps,
  ) {
    super(project, logicalId);
    const where = `Alarm ${logicalId}`;
    if (!props?.metric) throw new Error(`${where} needs metric, the project metric it watches.`);
    if (typeof props.threshold !== 'number' || !Number.isFinite(props.threshold)) throw new Error(`${where} needs threshold, a number.`);
    if (!['GT', 'GTE', 'LT', 'LTE'].includes(props.comparison as string)) throw new Error(`${where}: comparison is GT, GTE, LT or LTE.`);
    if (props.statistic !== undefined && props.statistic !== 'SUM' && props.statistic !== 'MAX') throw new Error(`${where}: statistic is SUM or MAX.`);
    whole(where, props, 'periods', 1, 60);
    whole(where, props, 'periodSeconds', 60, 86400);
    const periodSeconds = props.periodSeconds ?? 300;
    if (periodSeconds % 60 !== 0) throw new Error(`${where}: periodSeconds is whole minutes (a multiple of 60).`);
    const window = (props.periods ?? 1) * periodSeconds;
    if (window > 86400) throw new Error(`${where} looks ${window} seconds back; at most 86400 (one day).`);
    for (const [dim, value] of Object.entries(props.dimensions ?? {})) {
      if (typeof value !== 'string' || !METRIC_VALUE.test(value.trim())) {
        throw new Error(`${where}: the value of ${dim} must be a short code (letters, digits, _ - . : /, at most 64).`);
      }
      if (props.metric instanceof Metric && !(props.metric.props.dimensions ?? []).includes(dim)) {
        throw new Error(`${where}: the metric "${props.metric.name}" has no dimension "${dim}".`);
      }
    }
  }
  override dependencies(): string[] {
    return this.props.metric instanceof Metric ? [this.props.metric.logicalId] : [];
  }
}

// ---------------------------------------------------------------- Permissions

export interface RoleMembers {
  table: Ref<Table>;
  /** Holds the person's account email. */
  emailColumn: string;
  /** Every condition must hold: the column's value as text, or text that holds a JSON list with this in it. */
  where: Array<{ column: string; equals: string } | { column: string; contains: string }>;
}

export class Role extends Resource {
  readonly kind = 'Role' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: {
      name: string;
      description?: string;
      /** Who holds the role. `{ team }` gives it to everyone on a project team, whoever its managers add. */
      assignments?: GrantPrincipal[];
      /** Also who holds it: the people in a project table, such as a team list. Give that table `roleOnly: true`. */
      members?: RoleMembers;
      /**
       * Shorthand for table policies: `<table>_READ` (every row, read-only) or `<table>_WRITE` (every row, writable), where
       * `<table>` is a table in this project, or `TABLE` for all of them. The build refuses anything else.
       */
      permissions?: string[];
    },
  ) {
    super(project, logicalId);
    for (const a of props.assignments ?? []) checkPrincipal(a);
  }
  /** @internal */
  toManifest(): ManifestV2_role {
    return {
      logicalId: this.logicalId,
      name: this.props.name,
      ...(this.props.description ? { description: this.props.description } : {}),
      ...(this.props.assignments?.length ? { assignments: this.props.assignments.map((a) => principalOf(this.project, a)) } : {}),
      ...(this.props.members ? { members: { ...this.props.members, table: refId(this.props.members.table)! } } : {}),
      ...(this.props.permissions?.length ? { permissions: this.props.permissions } : {}),
    };
  }
  override dependencies(): string[] {
    return (this.props.assignments ?? []).flatMap(principalDependencies);
  }
}

/**
 * One side of a team's directory rule: a person matches when their department is one of `departments` OR their job
 * title is one of `titles` (exact, ignoring case and surrounding spaces), as their own organization's directory
 * reported it at their latest sign-in. List at least one value.
 */
export interface TeamDirectoryMatch {
  departments?: string[];
  titles?: string[];
}

/**
 * A team's directory rule. People who match `members` are on the team, and people who match `leads` run it, with
 * source DIRECTORY; they leave when they stop matching, and nobody removes them by hand. Each side is optional, but
 * the rule must name at least one value. Every deploy keeps the rule as written.
 */
export interface TeamDirectory {
  members?: TeamDirectoryMatch;
  leads?: TeamDirectoryMatch;
}

export interface TeamProps {
  /** The team's name in the company. Roles and grants name the team by it, so it must be unique in the project. */
  name: string;
  /** What the team is for. Leave it out to keep the description as it is. */
  description?: string;
  /**
   * The project team whose members also run this one: they add and remove its members and leads. It may be the team
   * itself. A `Team` or its logicalId. Without it the team is run by its leads.
   */
  managedBy?: Ref<Team>;
  /**
   * Emails of company members who become the first leads when the deploy creates the team. Used only then: later
   * deploys never change leads, which the team's leads run in the app. Use variables, so emails stay out of code.
   */
  leads?: string[];
  /** Puts people on the team, or makes them its leads, by their directory department or job title. */
  directory?: TeamDirectory;
}

/**
 * An Autessa team the project owns. Use it as a principal: `assignments: [{ team }]` on a `Role` gives the role to
 * everyone on the team, and `principal: { team }` on a `Grant` shares a resource with them.
 *
 *   const leads = new Team(project, 'tm_leads', { name: 'Support: Leads', managedBy: 'tm_leads' });
 *   const agents = new Team(project, 'tm_agents', { name: 'Support: Agents', managedBy: leads });
 *   new Role(project, 'r_agent', { name: 'Support agent', assignments: [{ team: agents }], permissions: ['Tickets_WRITE'] });
 *
 * A deploy creates the team, renames it, sets who manages it and keeps its directory rule; it never adds or removes
 * members or leads by hand. `leads` seeds the first leads of a team the deploy creates. The build refuses a team with
 * none of `leads`, `managedBy` or a directory rule with a `leads` side, since nobody would run it:
 *
 *   new Team(project, 'tm_ops', { name: 'Operations', leads: ['{{opsLeadEmail}}'], directory: { members: { departments: ['Operations'] } } });
 */
export class Team extends Resource {
  readonly kind = 'Team' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: TeamProps,
  ) {
    super(project, logicalId);
    if (!props?.name?.trim()) throw new Error(`Team ${logicalId} needs a name.`);
  }
  /** The team's name, as roles and grants name it. */
  get name(): string {
    return this.props.name;
  }
  override dependencies(): string[] {
    const m = refId(this.props.managedBy);
    return m && m !== this.logicalId ? [m] : [];
  }
  /** @internal */
  toManifest(): ManifestV2_team {
    return {
      logicalId: this.logicalId,
      name: this.props.name,
      ...(this.props.description ? { description: this.props.description } : {}),
      ...(this.props.managedBy !== undefined ? { managedBy: refId(this.props.managedBy)! } : {}),
      ...(this.props.leads !== undefined ? { leads: [...this.props.leads] } : {}),
      ...(this.props.directory !== undefined ? { directory: this.props.directory as ManifestV2_teamDirectory } : {}),
    };
  }
}

/**
 * `VIEW`, `USE`, `EDIT` or `ADMIN` (`READ`, `WRITE` and `PUBLISH` are the same three). A grant on a `SecretRef` or
 * `AppKey` is use-only: `VIEW` or `USE` give Use; a `SecretRef` may also be given `REVEAL` (only on a secret marked
 * revealable). `REVEAL` is refused on every other kind.
 */
export type GrantLevel = ManifestV2_level;

/**
 * An existing company role by name (for example `Developer`), a project `Team`, a company team by name, a member email
 * (use a variable), or the whole company. A project `Role` controls which table rows people see, so it can't be a principal.
 */
export type GrantPrincipal = { companyRole: string } | { team: Ref<Team> } | { group: string } | { member: string } | { company: true };

const PRINCIPAL_HINT = "Use { companyRole: '<name>' } for a company role, { team: <Team> } for a project team, or { group: '<team name>' } for a company team.";

/** Refuses a principal that isn't one of the shapes. A team given by logicalId is looked up at build. */
function checkPrincipal(p: GrantPrincipal): void {
  if (p && typeof p === 'object') {
    if ('team' in p) {
      if (p.team instanceof Team || (typeof p.team === 'string' && p.team)) return;
      throw new Error(`A team principal needs a Team or its logicalId. ${PRINCIPAL_HINT}`);
    }
    if ('company' in p || 'group' in p || 'member' in p || 'companyRole' in p) return;
  }
  throw new Error(`A project Role controls which table rows people see, so it can't be a principal. ${PRINCIPAL_HINT}`);
}

/** The project teams a principal names, for deploy order. */
function principalDependencies(p: GrantPrincipal): string[] {
  return p && typeof p === 'object' && 'team' in p ? [refId(p.team)!] : [];
}

/** Maps a principal to the manifest's `{type, name, email}`. A project team is named by its name. */
export function principalOf(project: Project, p: GrantPrincipal): ManifestV2_principal {
  checkPrincipal(p);
  if ('company' in p) return { type: 'COMPANY' };
  if ('team' in p) {
    const id = refId(p.team)!;
    const team = p.team instanceof Team ? p.team : project.find(id);
    if (!(team instanceof Team)) throw new Error(`A team principal names "${id}", which is not a project Team.`);
    return { type: 'TEAM', name: team.name };
  }
  if ('group' in p) return { type: 'TEAM', name: p.group };
  if ('member' in p) return { type: 'USER', email: p.member };
  return { type: 'ROLE', name: p.companyRole };
}

export interface GrantProps {
  principal: GrantPrincipal;
  resource: Ref;
  level: GrantLevel;
}

export class Grant extends Resource {
  readonly kind = 'Grant' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: GrantProps,
  ) {
    super(project, logicalId);
    checkPrincipal(props.principal);
  }
  override dependencies(): string[] {
    return [refId(this.props.resource)!, ...principalDependencies(this.props.principal)];
  }
  /** @internal */
  toManifest(): ManifestV2_grant {
    return { resource: refId(this.props.resource)!, principal: principalOf(this.project, this.props.principal), level: this.props.level };
  }
}

export class ApiKeyScope extends Resource {
  readonly kind = 'ApiKeyScope' as const;
  constructor(
    project: Project,
    logicalId: string,
    /** `name` is the existing client API key's name. Deploy never creates keys. */
    readonly props: { name: string; grants: Array<{ resource: Ref; permissions?: string[] }> },
  ) {
    super(project, logicalId);
  }
  override dependencies(): string[] {
    return this.props.grants.map((g) => refId(g.resource)!);
  }
  /** @internal */
  toManifest(): ManifestV2_apiKeyScope {
    return { logicalId: this.logicalId, keyName: this.props.name, resources: this.props.grants.map((g) => refId(g.resource)!) };
  }
}

export { refIds as _refIds };
