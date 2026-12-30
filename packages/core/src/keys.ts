/**
 * Which key works for which part of the API. When a call fails with 401 or 403, the error's `hint`
 * names the feature, the key that works for it, and where to get or set that key. Every Autessa SDK
 * uses the same table, so the advice reads the same in each language.
 */

/** The kinds of key Autessa issues. */
export type KeyKind = 'developer' | 'api' | 'deploy';

/** One row of the table: an API path prefix and what a key needs to reach it. */
export interface KeyRequirement {
  /** The path prefix, for example `/clients/aaf/`. */
  prefix: string;
  /** The feature, as the docs name it. */
  feature: string;
  /** What the failed call was trying to do, completing "This key can't ...". */
  action: string;
  /** The kind of key that works. */
  key: KeyKind;
  /** Where to get that key and what it needs. */
  need: string;
  /** Where to put the key. */
  setIn: string;
}

/** Where the developer key comes from. */
export const DEVELOPER_KEY_URL = 'https://builder.autessa.com/get-api-key';

const DEVELOPER_COVERS =
  "Developer keys (from Get a free API key) cover the firewall, SecurePass, evals, synthetic data, agent tools (messaging, approvals, MCP tools), RAG (tables and Drive) and agents. Made by a company admin, they also cover phone and running agents on Autessa's models";
const DEVELOPER_NEED = `${DEVELOPER_COVERS}. Get one at ${DEVELOPER_KEY_URL}, or create a key in Settings > API keys that is allowed to use this feature`;
const SET_API_KEY = 'Set it as AUTESSA_API_KEY, or pass { apiKey } to the client.';
const SET_DEPLOY_KEY = "Set it in the environment variable the stage's deployKeyEnv names (or AUTESSA_DEPLOY_KEY).";

function developer(prefix: string, feature: string, action: string): KeyRequirement {
  return { prefix, feature, action, key: 'developer', need: DEVELOPER_NEED, setIn: SET_API_KEY };
}

/** The rows for items people share (tables, Drives, agents): the developer key reaches the ones its owner can open. */
const SHARED = new Set(['/clients/autessadb/', '/clients/autessadb-drive/', '/clients/agents/']);

/** A row for one of those. */
function shared(prefix: string, feature: string, action: string, item: string, items: string): KeyRequirement {
  const need = `Use a developer key from ${DEVELOPER_KEY_URL}. It acts as you, so it reaches only the ${items} you can open: ask whoever owns this ${item} to share it with you, or ask a company admin. Older free keys don't reach ${items}, so create a new one`;
  return { prefix, feature, action, key: 'developer', need, setIn: SET_API_KEY };
}

/** A row for an admin-only permission: the developer key has it when a company admin created the key. */
function admin(prefix: string, feature: string, action: string, permission: string, setIn = SET_API_KEY, extra = ''): KeyRequirement {
  const need = `Use a developer key from ${DEVELOPER_KEY_URL} made by a company admin (you are one in the company you get when you sign up). Otherwise ask a company admin to create the key, or to give it the ${permission} permission in Settings > API keys${extra}`;
  return { prefix, feature, action, key: 'developer', need, setIn };
}

/** The table. The longest matching prefix wins. */
export const KEY_REQUIREMENTS: readonly KeyRequirement[] = [
  developer('/clients/aaf/', 'Firewall', 'use the firewall'),
  developer('/clients/call-redaction/', 'SecurePass (redact)', 'redact calls'),
  developer('/clients/evaluations/', 'Evals', 'run evals'),
  developer('/clients/synthetic-data/', 'Synthetic data (synth)', 'generate synthetic data'),
  developer('/clients/agent-tools/', 'Agent tools (messaging, approvals, MCP tools)', 'run agent tools'),
  shared('/clients/autessadb/', 'RAG (tables)', 'search or read this table', 'table', 'tables'),
  shared('/clients/autessadb-drive/', 'RAG (Drive)', 'read this Drive', 'Drive', 'Drives'),
  shared('/clients/agents/', 'Agents', 'talk to this agent', 'agent', 'agents'),
  admin(
    '/clients/agents/model-turn',
    "Autessa CDK (chat and dev on Autessa's models)",
    "run agents on Autessa's models",
    '"Run agents locally"',
    'Set an API key as AUTESSA_API_KEY, or a deploy key as AUTESSA_DEPLOY_KEY.',
    '. A deploy key with "Run agents locally" also works',
  ),
  admin('/clients/phone/', 'Phone', 'manage phone numbers', 'Phone numbers'),
  {
    prefix: '/clients/webinars/',
    feature: 'Webinars',
    action: 'manage webinars',
    key: 'developer',
    need: `Use a developer key from ${DEVELOPER_KEY_URL}, or a key from Settings > API keys with Webinars turned on. It acts as you, so you need the Webinars permission in the company: a company admin gives it on the Team page. Free keys made before Webinars was added don't have it, so create a new one`,
    setIn: SET_API_KEY,
  },
  {
    prefix: '/clients/cards/',
    feature: 'Agent Cards',
    action: 'pay with Agent Cards',
    key: 'api',
    need: 'Agent Cards needs an API key a company admin creates in Settings > API keys with "Pay with Agent Cards" turned on, and a card bound to that key in Agent Cards',
    setIn: SET_API_KEY,
  },
  {
    prefix: '/clients/deploy/',
    feature: 'Autessa CDK',
    action: 'do this deploy step',
    key: 'deploy',
    need: 'The CDK uses deploy keys, which a company admin creates in Settings > Deploy keys. diff needs "Preview changes", deploy needs "Deploy", chat --stage needs "Chat with agents from your machine", and publish needs "Publish to Marketplace"',
    setIn: SET_DEPLOY_KEY,
  },
];

/** The row for a path (the longest matching prefix), or undefined when no row covers it. */
export function keyRequirementFor(path: string | undefined): KeyRequirement | undefined {
  if (!path) return undefined;
  const p = path.split('?')[0]!;
  let best: KeyRequirement | undefined;
  for (const r of KEY_REQUIREMENTS) {
    const hit = p.startsWith(r.prefix) || p === r.prefix.replace(/\/$/, '');
    if (hit && (!best || r.prefix.length > best.prefix.length)) best = r;
  }
  return best;
}

/**
 * The plain-language hint for a key problem on `path`: which feature, which key works, and where to set it.
 * `reason` is `missing` when no key was given, else `reach` (the key was refused for this call: it is wrong,
 * expired, or can't use this feature). Undefined when no row covers the path, and when the server's message already
 * says what is wrong: then another key is not the answer. With `status` 401 the key itself was refused, so the hint isn't
 * about one tool or table the message names.
 */
export function keyHintFor(
  path: string | undefined,
  reason: 'missing' | 'reach' = 'reach',
  serverMessage?: string,
  status?: number,
): string | undefined {
  const r = keyRequirementFor(path);
  if (!r) return undefined;
  if (reason === 'reach' && saysWhy(serverMessage)) return undefined;
  if (reason === 'reach' && isWrongKey(serverMessage) && !SHARED.has(r.prefix)) {
    return `The key is wrong, or it was deleted. Use the whole key${r.key === 'deploy' ? '' : ', <keyId>:<secret>'}. ${r.setIn}`;
  }
  // The server refused one tool, table, Drive or agent, not the whole feature: the key is the right kind.
  const item = reason === 'reach' && status !== 401 ? deniedItem(serverMessage) : undefined;
  if (item) {
    return `This key can reach ${r.feature}, but isn't allowed to use this ${item}. Ask whoever owns it to share it with you, or ask a company admin to give the key access in Settings > API keys.`;
  }
  const lead = reason === 'missing' ? `${r.feature} needs a key.` : `This key can't ${r.action} (${r.feature}).`;
  return `${lead} ${r.need}. ${r.setIn}`;
}

/** True when the message names the permission that is missing, or says that the key is turned off. */
function saysWhy(serverMessage: string | undefined): boolean {
  return /\b[A-Z]+(?:_[A-Z]+)+\b|\bdisabled\b/.test(serverMessage ?? '');
}

/** True for the answer to a key that doesn't exist, or that isn't the whole key. */
function isWrongKey(serverMessage: string | undefined): boolean {
  return /\binvalid (?:api key|or expired credential)\b/i.test(serverMessage ?? '');
}

/** The item a 403 names when the key may use the feature but not that one resource ("this tool", "this Drive"). */
export function deniedItem(serverMessage: string | undefined): string | undefined {
  const m = /\b(?:this|that) (tool|table|drive|agent|file|folder|row|app)\b/i.exec(serverMessage ?? '');
  return m ? (m[1]!.toLowerCase() === 'drive' ? 'Drive' : m[1]!.toLowerCase()) : undefined;
}
