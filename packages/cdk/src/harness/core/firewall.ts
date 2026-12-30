/**
 * What a project says about the AI Application Firewall, checked offline: an agent's `firewall`, external agents, Company Firewall
 * Settings, what an agent may do with its tools, and a tool's own settings. The names, values and limits come from the deploy
 * API's schema, so nothing here lists them. What depends on several settings or on the tenant, the deploy preview checks.
 */
import settings from './firewall-settings.json';
import type { Json } from './db';

/** The part of JSON Schema that the settings are described with. */
export interface SettingSchema {
  type?: string | string[];
  enum?: string[];
  properties?: Record<string, SettingSchema>;
  items?: SettingSchema;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

type SettingsName = 'agentFirewall' | 'companyFirewallSettings' | 'authGate' | 'disclosure' | 'toolCallChecks';

/** Every firewall setting there is, from the deploy API's schema. */
export const FIREWALL_SETTINGS: Readonly<Record<SettingsName, SettingSchema>> = (settings as unknown as { settings: Record<SettingsName, SettingSchema> }).settings;

const PERMISSION: SettingSchema = FIREWALL_SETTINGS.agentFirewall.properties!['tools']!.properties!['defaults']!.properties!['permission']!;
const ON_OFF: SettingSchema = FIREWALL_SETTINGS.agentFirewall.properties!['status']!;

const has = (o: object, name: string): boolean => Object.prototype.hasOwnProperty.call(o, name);
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A `{{variable}}` is filled in at deploy, so only the deploy preview can check it. */
const isPlaceholder = (v: unknown): boolean => typeof v === 'string' && v.includes('{{');

function choices(values: string[]): string {
  return values.length === 1 ? values[0]! : `${values.slice(0, -1).join(', ')} or ${values[values.length - 1]!}`;
}

/** Settings somebody may look for in an agent's `verification`, and where they are. */
const COMPANY_VERIFICATION = ['methods', 'passphrase', 'verifiedForMinutes', 'maxAttempts', 'lockoutMinutes', 'lockoutEnds'];
const WHERE_TO_SET_IT =
  "How people verify is set for the whole company, in Company Firewall Settings. verification.skipMethods lists the ways that this agent doesn't use.";

/**
 * What is wrong with `value`, in the words the deploy API uses. `null` puts a setting back to its default, so it is never wrong.
 *
 * @param show false = never repeat a value, because it may be a secret in the wrong place
 */
export function settingProblems(schema: SettingSchema, value: unknown, path = '', show = true): string[] {
  if (value === undefined || value === null || isPlaceholder(value)) return [];
  if (schema.properties) {
    if (!isObject(value)) return [`${path || 'The settings'} must be an object.`];
    return Object.entries(value).flatMap(([name, v]) => {
      const at = path ? `${path}.${name}` : name;
      const known = has(schema.properties!, name) ? schema.properties![name]! : undefined;
      if (!known && path === 'verification' && COMPANY_VERIFICATION.includes(name)) return [`"${at}" isn't a setting. ${WHERE_TO_SET_IT}`];
      if (!known) return [`"${at}" isn't a setting. ${path ? `${path} has ` : 'The settings are '}${Object.keys(schema.properties!).join(', ')}.`];
      return settingProblems(known, v, at, show);
    });
  }
  if (schema.enum) {
    if (typeof value !== 'string') return [`${path} must be ${choices(schema.enum)}.`];
    return schema.enum.includes(value) ? [] : [`${path} must be ${choices(schema.enum)}${show ? `, not "${value}"` : ''}.`];
  }
  if (schema.items) {
    if (!Array.isArray(value)) return [`${path} must be a list.`];
    const max = schema.maxItems ?? Infinity;
    const tooMany = value.length > max ? [`${path} can have at most ${max} entries.`] : [];
    return [...tooMany, ...value.slice(0, max).flatMap((v, i) => settingProblems(schema.items!, v, `${path}[${i}]`, show))];
  }
  if (schema.minimum !== undefined) {
    if (!Number.isInteger(value)) return [`${path} must be a whole number.`];
    return (value as number) < schema.minimum || (value as number) > schema.maximum! ? [`${path} must be ${schema.minimum} to ${schema.maximum!}.`] : [];
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path} must be text.`];
    if (!value.trim()) return [`${path} can't be empty.`];
    return value.length > schema.maxLength! ? [`${path} can be at most ${schema.maxLength!} characters.`] : [];
  }
  return [];
}

// ---------------------------------------------------------------- What is gone

export const FIREWALL_POLICY_GONE =
  "Firewall policies are gone: each agent has its own firewall config. Set it on the agent, for example firewall: { userInputs: { promptInjection: 'BLOCK' } }.";

const OLD_TOOL_SETTINGS: ReadonlyArray<readonly [block: string, old: string, now: string]> = [
  ['authGate', 'enabled', 'status'],
  ['authGate', 'freshnessMinutes', 'verifiedForMinutes'],
  ['authGate', 'passphraseId', 'passphrase'],
  ['disclosure', 'path', 'recordPath'],
  ['disclosure', 'sensitive', 'returnsSensitiveData'],
];
const OLD_METHODS: Readonly<Record<string, string>> = { TOTP: 'AUTHENTICATOR_CODE', PUSH_APPROVE: 'APPROVE_ON_PHONE', WORD_OF_DAY: 'WORD_OF_THE_DAY' };

/** The old names in a tool's settings, each with the one that took its place. */
export function oldToolSettings(tool: Json): string[] {
  const names = (of: string): string[] =>
    OLD_TOOL_SETTINGS.filter(([block, old]) => block === of && isObject(tool?.[block]) && old in tool[block]).map(([block, old, now]) => `${block}.${old} is now ${block}.${now}`);
  const methods: unknown[] = Array.isArray(tool?.authGate?.methods) ? tool.authGate.methods : [];
  const old = methods.filter((m): m is string => typeof m === 'string' && has(OLD_METHODS, m)).map((m) => `the method ${m} is now ${OLD_METHODS[m]!}`);
  return [...names('authGate'), ...old, ...names('disclosure')];
}

// ---------------------------------------------------------------- One resource

/** The problems with a tool's `authGate`, `disclosure` and `toolCallChecks`. */
export function toolSettingProblems(tool: Json): string[] {
  const old = oldToolSettings(tool);
  if (old.length) return [`has settings with their old names: ${old.join(', ')}. On and off are ON and OFF, and returnsSensitiveData is YES, NO or UNKNOWN.`];
  return (['disclosure', 'authGate', 'toolCallChecks'] as const).flatMap((block) => settingProblems(FIREWALL_SETTINGS[block], tool?.[block], block));
}

/** Where a config says WAIT_FOR_APPROVAL, except in text that somebody wrote. */
function approvals(value: unknown, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => approvals(v, `${path}[${i}]`));
  if (isObject(value)) return Object.entries(value).flatMap(([k, v]) => approvals(v, path ? `${path}.${k}` : k));
  const written = /\.list\[\d+\]$|\.(rule|tool|mcpServer|recordPath|passphrase)$|^blockedResponseText$/.test(path);
  return value === 'WAIT_FOR_APPROVAL' && !written ? [path] : [];
}

/** The problems with an agent's firewall config. `external`: the agent runs in the customer's own app. */
export function firewallConfigProblems(config: unknown, external: boolean): string[] {
  if (typeof config === 'string' || (isObject(config) && 'policy' in config)) return [FIREWALL_POLICY_GONE];
  const problems = settingProblems(FIREWALL_SETTINGS.agentFirewall, config);
  if (problems.length || !isObject(config)) return problems;
  if (external) {
    for (const at of approvals(config, '')) {
      problems.push(`${at} can't be WAIT_FOR_APPROVAL on an external agent, because approving needs a company admin who signs in to Autessa. Use VERIFY_FIRST or ${at.endsWith('permission') ? 'BLOCKED' : 'BLOCK'}.`);
    }
  }
  const list: unknown = config['tools']?.list;
  (Array.isArray(list) ? list : []).forEach((t: unknown, i) => {
    if (!isObject(t)) return; // null, or a variable
    const at = `tools.list[${i}]`;
    if (t['tool'] === undefined) problems.push(`${at}.tool is needed: the tool's name.`);
    if (external && t['mcpServerId'] !== undefined) problems.push(`${at}.mcpServerId is for an Autessa agent. Use mcpServer, the server's name in the app.`);
    if (!external && t['mcpServer'] !== undefined) problems.push(`${at}.mcpServer is for an external agent. Use mcpServerId, the ID of the server in Autessa.`);
    else if (!external && t['mcpServerId'] === undefined) {
      problems.push(`${at}.mcpServerId is needed: two servers can use the same tool name. A tool that was added to Autessa is set up in its own config instead.`);
    }
  });
  const limits: unknown = config['data']?.sensitiveRecordLimits;
  (external && Array.isArray(limits) ? limits : []).forEach((l: unknown, i) => {
    if (isObject(l) && l['toolId'] !== undefined) problems.push(`data.sensitiveRecordLimits[${i}].toolId is for an Autessa agent. Use tool, the name the app calls the tool by.`);
  });
  return problems;
}

/** The project's tools and MCP servers that a config names, by logicalId. */
export function firewallReferences(config: unknown): { tools: string[]; mcpServers: string[] } {
  const c = isObject(config) ? config : {};
  const entries = [c['tools']?.list, c['data']?.sensitiveRecordLimits].flatMap((list: unknown) => (Array.isArray(list) ? list : [])).filter(isObject);
  const named = (field: string): string[] => [...new Set(entries.map((e) => e[field]).filter((x): x is string => typeof x === 'string' && !isPlaceholder(x)))];
  return { tools: named('toolId'), mcpServers: named('mcpServerId') };
}

/** The problems with Company Firewall Settings. Never repeats a value: it may be a secret word or a passphrase. */
export function companyFirewallProblems(value: unknown): string[] {
  if (isObject(value) && 'passphrases' in value) {
    return ["passphrases never go in a project. Add one in Company Firewall Settings or with an API key, and give its name here, with passphrase."];
  }
  const problems = settingProblems(FIREWALL_SETTINGS.companyFirewallSettings, value, '', false);
  const methods: unknown = isObject(value) ? value['methods'] : undefined;
  if (problems.length || !Array.isArray(methods)) return problems;
  const known = methods.filter((m): m is string => typeof m === 'string' && !isPlaceholder(m));
  return [...new Set(known.filter((m, i) => known.indexOf(m) !== i))].map((m) => `${m} is in methods twice.`);
}

// ---------------------------------------------------------------- The whole manifest

/** Every problem with what the manifest says about the firewall. */
export function firewallProblems(manifest: Json): string[] {
  const out: string[] = [];
  const res: Json = manifest?.resources ?? {};
  const kindOf = new Map<string, string>();
  for (const [kind, list] of Object.entries(res)) for (const r of (list ?? []) as Json[]) kindOf.set(String(r?.logicalId), kind);
  const say = (where: string, problems: string[]): void => problems.forEach((p) => void out.push(`${where}${p}`));

  if (manifest?.firewallPolicies?.length) out.push(FIREWALL_POLICY_GONE);
  const names = new Map<string, string>();
  for (const a of (res['agents'] ?? []) as Json[]) {
    const where = `Agent "${String(a.logicalId)}"`;
    if (a.firewallPolicy !== undefined && a.firewallPolicy !== null) out.push(`${where}: ${FIREWALL_POLICY_GONE}`);
    if (typeof a.agent?.name === 'string') names.set(a.agent.name.toLowerCase(), String(a.logicalId));
    if (Array.isArray(a.agent?.tools)) a.agent.tools.forEach((t: Json, i: number) => say(`${where}: `, settingProblems(PERMISSION, t?.permission, `tools[${i}].permission`)));
    say(`${where}: `, settingProblems(ON_OFF, a.agent?.voiceConfig?.voiceWatermark, 'voiceConfig.voiceWatermark'));
    if (a.firewall === undefined || a.firewall === null) continue;
    const problems = firewallConfigProblems(a.firewall, false);
    say(`${where}, firewall: `, problems);
    if (problems.length) continue;
    const named = firewallReferences(a.firewall);
    for (const id of named.tools) if (kindOf.get(id) !== 'tools') out.push(`${where}, firewall: toolId "${id}" isn't a tool in the project.`);
    for (const id of named.mcpServers) if (kindOf.get(id) !== 'mcpServers') out.push(`${where}, firewall: mcpServerId "${id}" isn't an MCP server in the project.`);
  }
  for (const m of (res['managers'] ?? []) as Json[]) {
    const where = `Multi-Agent "${String(m.logicalId)}"`;
    say(`${where}: `, settingProblems(ON_OFF, m.manager?.voiceConfig?.voiceWatermark, 'voiceConfig.voiceWatermark'));
    if (m.firewall !== undefined) out.push(`${where} can't have a firewall. A Multi-Agent uses the firewall configs of its agents.`);
  }
  for (const t of (res['tools'] ?? []) as Json[]) {
    const problems = toolSettingProblems(t.tool ?? {});
    say(`Tool "${String(t.logicalId)}"${problems[0]?.startsWith('has settings') ? ' ' : ': '}`, problems);
  }
  const external = new Map<string, string>();
  for (const a of (res['externalAgents'] ?? []) as Json[]) {
    const id = String(a.logicalId);
    const where = `External agent "${id}"`;
    for (const field of Object.keys(a)) {
      if (['logicalId', 'name', 'firewall'].includes(field)) continue;
      out.push(`${where} has no "${field}".${field === 'firewallId' ? ` Autessa makes the firewallId. Use {{ref:${id}}} where you need it.` : ''}`);
    }
    const name = a.name === undefined ? id : a.name;
    if (typeof name !== 'string' || !name.trim() || name.length > 120) out.push(`${where}: name must be 1 to 120 characters.`);
    else {
      const key = name.trim().toLowerCase();
      if (external.has(key)) out.push(`External agents "${external.get(key)!}" and "${id}" are both named "${name}". Give each its own name.`);
      if (names.has(key)) out.push(`External agent "${id}" has the same name as the agent "${names.get(key)!}". Give it another name.`);
      external.set(key, id);
    }
    say(`${where}, firewall: `, firewallConfigProblems(a.firewall, true));
  }
  const global = (res['companyFirewallSettings'] ?? []) as Json[];
  if (global.length > 1) out.push('A project can have one companyFirewallSettings entry: a company has one set of them.');
  for (const g of global) say(`Company Firewall Settings "${String(g.logicalId)}": `, companyFirewallProblems(g.settings));
  for (const p of (res['phoneNumbers'] ?? []) as Json[]) {
    const ext = p.routing?.externalAgent;
    const where = `PhoneNumber "${String(p.logicalId)}": routing.externalAgent`;
    if (ext?.firewall === true) out.push(`${where}.firewall is gone. Set firewallId instead: the external agent whose firewall config checks the calls, such as {{ref:VoiceBot}}.`);
    const ref = typeof ext?.firewallId === 'string' ? /\{\{\s*ref:([A-Za-z][A-Za-z0-9_.-]*)\s*\}\}/.exec(ext.firewallId)?.[1] : undefined;
    if (ref !== undefined && kindOf.get(ref) !== 'externalAgents') out.push(`${where}.firewallId names {{ref:${ref}}}, which isn't an external agent in the project.`);
  }
  return out;
}
