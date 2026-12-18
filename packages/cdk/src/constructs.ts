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
  ManifestV2_apiKeyScope,
  ManifestV2_appAuth,
  ManifestV2_grant,
  ManifestV2_level,
  ManifestV2_principal,
  ManifestV2_role,
  ManifestV2_rowLevelSecurity,
  ManifestV2_variable,
} from '@autessa/core';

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
  | 'Type'
  | 'Tool'
  | 'Agent'
  | 'Manager'
  | 'Trigger'
  | 'ScheduledEvent'
  | 'Webhook'
  | 'McpServer'
  | 'App'
  | 'PhoneNumber'
  | 'AppKey'
  | 'FirewallPolicy'
  | 'SecretRef'
  | 'Role'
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
  get token(): string {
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
  /** Hidden from people and keys without unmask permission. */
  masked?: boolean;
  /** Marks personal or regulated data. */
  sensitive?: boolean;
  /** Choices for SINGLE_SELECT and MULTI_SELECT. */
  options?: string[];
  /** A note kept with the column (shown in the table editor and to AI assistants). */
  comment?: string;
}

export interface RlsPolicyProps {
  name?: string;
  /** `READ` limits which rows the roles see. With `WRITE` or `DELETE`, writes are held to the same rows. */
  operations: Array<'READ' | 'WRITE' | 'DELETE'>;
  /** Row filter, in the AutessaDB role API's `rowPredicate` shape (`{whereGroups, groupsLogicalOperator}`). */
  predicate: Record<string, unknown>;
  /** The project roles the policy applies to (at least one). */
  roles: Ref<Role>[];
  /** Per-column visibility and masking for these roles. */
  columnRules?: Array<{ columnName: string; visibility?: string; maskStrategy?: string; writable?: boolean }>;
}

export interface TableProps {
  name?: string;
  columns: ColumnProps[];
  /** Accepted by the deploy API, but not applied to the table yet: `unique` is not enforced. */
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
}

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
  }

  override dependencies(): string[] {
    return Object.values(this.props.rowLevelSecurity ?? {}).flatMap((p) => refIds(p.roles) ?? []);
  }

  /** @internal */
  rlsPolicies(): ManifestV2_rowLevelSecurity[] {
    const out: ManifestV2_rowLevelSecurity[] = [];
    const seen = new Set<string>();
    for (const [id, p] of Object.entries(this.props.rowLevelSecurity ?? {})) {
      const roles = refIds(p.roles) ?? [];
      if (!roles.length) throw new Error(`Table ${this.logicalId}: row-level security "${id}" needs at least one role.`);
      const writes = p.operations.some((o) => o === 'WRITE' || o === 'DELETE');
      for (const role of roles) {
        if (seen.has(role)) throw new Error(`Table ${this.logicalId}: role "${role}" has two row-level security policies. Combine them into one.`);
        seen.add(role);
        out.push({
          table: this.logicalId,
          role,
          rowPredicate: p.predicate,
          ...(p.columnRules ? { columnRules: p.columnRules } : {}),
          ...(writes ? { writeCheck: 'SAME_AS_READ' as const } : {}),
        });
      }
    }
    return out;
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

export type AuthGateMethod = 'WORD_OF_DAY' | 'PASSPHRASE' | 'TOTP' | 'PUSH_APPROVE' | 'APP_RECORD';

/**
 * Verify before use: before an agent runs the tool, the person proves who they are, whatever the firewall's mode.
 * With `APP_RECORD`, a caller who isn't a member keys in `verifyFields`, `verifierTool` checks them against the app's
 * own records and answers `{ verified, subject }`, and `subject` fills `subjectArg`, so the tool acts only for them.
 */
export interface AuthGate {
  /** Default true. */
  enabled?: boolean;
  /** Each is asked in turn. Leave out for the company's own methods. */
  methods?: AuthGateMethod[];
  /** Which company passphrase `PASSPHRASE` asks for. */
  passphraseId?: string;
  /** A verification older than this is asked again. 1 to 1440. */
  freshnessMinutes?: number;
  /** `APP_RECORD`: the tool that checks what the caller keys in. */
  verifierTool?: Ref<Tool>;
  /** `APP_RECORD`: what the caller keys in, at most four. */
  verifyFields?: VerifyField[];
  /** `APP_RECORD`: the argument of this tool that the verified person's id always fills. */
  subjectArg?: string;
}

const GATE_METHODS: readonly string[] = ['WORD_OF_DAY', 'PASSPHRASE', 'TOTP', 'PUSH_APPROVE', 'APP_RECORD'];

function checkAuthGate(logicalId: string, g: AuthGate): void {
  const fail = (why: string): never => {
    throw new Error(`Tool ${logicalId}: ${why}`);
  };
  const methods = g.methods ?? [];
  const bad = methods.find((m) => !GATE_METHODS.includes(m));
  if (bad) fail(`authGate method "${bad}" is not one of ${GATE_METHODS.join(', ')}.`);
  if (g.methods && !methods.length) fail('authGate.methods is empty. Leave it out for the company\'s own methods.');
  if (methods.includes('PASSPHRASE') && !g.passphraseId) fail('authGate needs passphraseId with PASSPHRASE.');
  if (g.freshnessMinutes !== undefined && !(Number.isInteger(g.freshnessMinutes) && g.freshnessMinutes >= 1 && g.freshnessMinutes <= 1440)) fail('authGate.freshnessMinutes must be 1 to 1440.');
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
  connectors?: string[];
  secrets?: Ref<SecretRef>[];
  /** Verify before use. See {@link AuthGate}. */
  authGate?: AuthGate;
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
    if (props.authGate) checkAuthGate(logicalId, props.authGate);
    this.props = props.tool ? { ...props, tool: withEnvelopeFlags(logicalId, props.tool) } : props;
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

export interface AgentProps {
  name?: string;
  /** What the agent is told to do. */
  instructions?: string;
  /** `small` (the default), `large`, or a model slug from the catalog. */
  model?: AgentModel;
  /** Tools the agent can call. */
  tools?: Ref<Tool>[];
  /** The agent's firewall: a FirewallPolicy, or its settings (a policy named `<agent>Firewall` is made for you). */
  firewall?: Ref<FirewallPolicy> | { name?: string; policy: Record<string, unknown> };
  /** Memory settings, passed to the platform as the agent's `memory`. */
  memory?: boolean | Record<string, unknown>;
  /** Advanced agent settings, passed through as-is. A key set here wins over the shorthand above. */
  agent?: Record<string, unknown>;
  mcpServer?: Ref<McpServer>;
  /** Knowledge table the agent grounds on. */
  table?: Ref<Table>;
  /** The same as `firewall` with a FirewallPolicy. */
  firewallPolicy?: Ref<FirewallPolicy>;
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
  // The platform picks MCP or SEARCH itself for an agent bound to a server or a table.
  if (Object.keys(out).length && p.mcpServer === undefined && p.table === undefined) out['agentType'] = 'SIMPLE';
  return out;
}

export class Agent extends Resource {
  readonly kind = 'Agent' as const;
  readonly props: AgentProps;
  constructor(project: Project, logicalId: string, props: AgentProps = {}) {
    super(project, logicalId);
    let firewallPolicy = props.firewallPolicy;
    if (props.firewall !== undefined) {
      const f = props.firewall;
      const policy = typeof f === 'string' || f instanceof FirewallPolicy ? f : new FirewallPolicy(project, `${logicalId}Firewall`, f);
      if (firewallPolicy !== undefined && refId(firewallPolicy) !== refId(policy)) {
        throw new Error(`Agent ${logicalId}: firewall and firewallPolicy name different policies. Use one.`);
      }
      firewallPolicy = policy;
    }
    this.props = { ...props, ...(firewallPolicy !== undefined ? { firewallPolicy } : {}) };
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
    return [
      ...(refIds(this.props.tools) ?? []),
      ...[this.props.mcpServer, this.props.table, this.props.firewallPolicy].map(refId).filter((x): x is string => !!x),
    ];
  }
}

export class Manager extends Resource {
  readonly kind = 'Manager' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: { name?: string; manager?: Record<string, unknown>; agents: Ref<Agent>[] },
  ) {
    super(project, logicalId);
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
  /** When it fires, for example `ROW_INSERTED` or `ROW_UPDATED`. */
  type: string;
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
  }
  override dependencies(): string[] {
    return this.props.authSecret ? [refId(this.props.authSecret)!] : [];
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
  /** The app's source folder, for example `apps/portal`. Its source is uploaded and Autessa builds it on publish. */
  dir: string;
  /** The file served as the app's page, one of its files. Default `index.html`. */
  entry?: string;
  /** For plain static sites: build here with `npm run build` and upload this folder inside `dir` as it is. */
  outDir?: string;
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
  tables?: Ref<Table>[];
  /**
   * What the app's visitors may reach, applied on every deploy. Leave it out to keep the app's
   * grants as they are. Not for `COMPANY_MEMBERS` apps, which act as each viewer.
   */
  grants?: AppGrants;
}

export type AppTableOperation = 'READ' | 'WRITE' | 'DELETE';

/** A hosted app's grants: the tools, agents, managers and tables its visitors may reach. */
export interface AppGrants {
  tools?: Ref<Tool>[];
  agents?: Ref<Agent>[];
  managers?: Ref<Manager>[];
  tables?: Array<{ table: Ref<Table>; operations: AppTableOperation[] }>;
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
export type PhoneExternalAgent = Omit<ExternalAgentRouting, 'authSecretName'> & {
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
  }
  override dependencies(): string[] {
    const r = this.props.routing;
    if (!r) return [];
    if ('agent' in r) return [refId(r.agent)!];
    return r.externalAgent.authSecret ? [refId(r.externalAgent.authSecret)!] : [];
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
  scopes: Array<{ ref: Ref<Table>; operations?: Array<'READ' | 'WRITE' | 'DELETE'> }>;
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

/** The settings Autessa accepts in a firewall policy. Anything else is refused at deploy, so `build` refuses it first. */
export const FIREWALL_POLICY_SETTINGS = [
  'agentSetting', 'anomaly', 'callerId', 'challenge', 'checkToolResults', 'disclosure', 'egressAllowlist', 'failMode',
  'injectionThreshold', 'judgeEnabled', 'maxRowsReadPerRun', 'mode', 'profile', 'rules', 'safeReply', 'scanEveryToolCall', 'sensitiveDataOut',
  'session', 'socialEngineering', 'toolAllowlist', 'toolDefinitions', 'toolResults', 'voiceAuthenticity', 'watermark', 'wordOfDay',
] as const;

export class FirewallPolicy extends Resource {
  readonly kind = 'FirewallPolicy' as const;
  constructor(
    project: Project,
    logicalId: string,
    /** `policy` holds the policy settings (rules, modes, limits); see FIREWALL_POLICY_SETTINGS for the names. */
    readonly props: { name?: string; policy: Record<string, unknown> },
  ) {
    super(project, logicalId);
    const known = new Set<string>(FIREWALL_POLICY_SETTINGS);
    const unknown = Object.keys(props.policy ?? {}).filter((k) => !known.has(k));
    if (unknown.length) {
      throw new Error(
        `FirewallPolicy ${logicalId}: ${unknown.map((k) => `"${k}"`).join(', ')} isn't a firewall setting. ` +
          `Use: ${FIREWALL_POLICY_SETTINGS.join(', ')}. To block prompt injection, set injectionThreshold and add a BLOCK rule on injection.score.`,
      );
    }
  }
}

// ---------------------------------------------------------------- Permissions

export class Role extends Resource {
  readonly kind = 'Role' as const;
  constructor(
    project: Project,
    logicalId: string,
    readonly props: {
      name: string;
      description?: string;
      /** Who holds the role. */
      assignments?: GrantPrincipal[];
      /**
       * Shorthand for table policies: `<table>_READ` (every row, read-only) or `<table>_WRITE` (every row, writable), where
       * `<table>` is a table in this project, or `TABLE` for all of them. The build refuses anything else.
       */
      permissions?: string[];
    },
  ) {
    super(project, logicalId);
  }
  /** @internal */
  toManifest(): ManifestV2_role {
    return {
      logicalId: this.logicalId,
      name: this.props.name,
      ...(this.props.description ? { description: this.props.description } : {}),
      ...(this.props.assignments?.length ? { assignments: this.props.assignments.map((a) => principalOf(this.project, a)) } : {}),
      ...(this.props.permissions?.length ? { permissions: this.props.permissions } : {}),
    };
  }
}

export type GrantLevel = ManifestV2_level;

/**
 * An existing company role by name (for example `Developer`), a team name, a member email (use a variable), or the
 * whole company. A project `Role` controls which table rows people see, so it can't be a principal.
 */
export type GrantPrincipal = { companyRole: string } | { group: string } | { member: string } | { company: true };

/** Maps a principal to the manifest's `{type, name, email}`. */
export function principalOf(_project: Project, p: GrantPrincipal): ManifestV2_principal {
  if ('company' in p) return { type: 'COMPANY' };
  if ('group' in p) return { type: 'TEAM', name: p.group };
  if ('member' in p) return { type: 'USER', email: p.member };
  if ('companyRole' in p) return { type: 'ROLE', name: p.companyRole };
  throw new Error(
    "A project Role controls which table rows people see, so it can't be a principal. Use { companyRole: '<name>' } for a company role, or { group: '<team>' }.",
  );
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
    principalOf(project, props.principal);
  }
  override dependencies(): string[] {
    return [refId(this.props.resource)!];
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
