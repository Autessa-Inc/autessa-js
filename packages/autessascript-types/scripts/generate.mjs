#!/usr/bin/env node
/**
 * Generates index.d.ts (editor types for AutessaScript `.as` files) from data/sdk-manifest.json: the
 * `autessa.*` methods scripts can call at runtime, with the names the runtime gives them, their docs and
 * their request/response schemas.
 *
 *   node scripts/generate.mjs
 *
 * data/sdk-manifest.json is written by the repo's scripts/sync-autessascript-sdk.mjs from the platform's
 * SDK manifest (which also refreshes the CDK's list of runtime names); run that to pick up new methods.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');
const ref = JSON.parse(readFileSync(join(pkgDir, 'data', 'sdk-manifest.json'), 'utf8'));

const RESERVED = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with']);

const ident = (s) => String(s).replace(/[^A-Za-z0-9_$]/g, '_').replace(/^(\d)/, '_$1');
const pascal = (parts) => parts.map((p) => String(p).replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')).join('');
const propKey = (k) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) && !RESERVED.has(k) ? k : JSON.stringify(k));

/** Escapes text for a JSDoc block. */
const doc = (lines, indent) => {
  const text = lines.filter(Boolean).join('\n\n').replace(/\*\//g, '*\\/');
  if (!text) return '';
  return `${indent}/**\n${text.split('\n').map((l) => `${indent} *${l ? ` ${l}` : ''}`).join('\n')}\n${indent} */\n`;
};

const typeNames = new Map(Object.keys(ref.types).map((n) => [n, ident(n)]));

function tsType(s, indent) {
  if (!s || typeof s !== 'object') return 'unknown';
  if (s.schemaRef) return typeNames.has(s.schemaRef) ? `Types.${typeNames.get(s.schemaRef)}` : 'unknown';
  if (Array.isArray(s.enumValues) && s.enumValues.length) return s.enumValues.map((v) => JSON.stringify(v)).join(' | ');
  switch (s.type) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array':
      return `Array<${tsType(s.items, indent)}>`;
    case 'object': {
      const props = Object.entries(s.properties ?? {});
      if (!props.length) return 'Record<string, any>';
      return `{\n${props.map(([k, v]) => propLine(k, v, `${indent}  `)).join('')}${indent}}`;
    }
    default:
      return 'any';
  }
}

function propLine(name, s, indent, required = false) {
  const notes = [];
  if (s && typeof s.doc === 'string') notes.push(s.doc);
  if (s && s.format === 'resource-id') notes.push(`Resource id${s.resource ? ` (${s.resource})` : ''}.`);
  else if (s && s.format) notes.push(`Format: ${s.format}.`);
  return `${doc(notes, indent)}${indent}${propKey(name)}${required ? '' : '?'}: ${tsType(s, indent)};\n`;
}

/** Request bodies mark their required fields; response fields stay optional. */
function objectBody(s, indent, withRequired = false) {
  const required = new Set(withRequired && Array.isArray(s?.required) ? s.required : []);
  const props = Object.entries(s?.properties ?? {});
  return props.map(([k, v]) => propLine(k, v, indent, required.has(k))).join('');
}

// ---- Types
let types = '';
for (const [name, s] of Object.entries(ref.types)) {
  if (s.type === 'object' || s.properties) {
    types += `    interface ${typeNames.get(name)} {\n${objectBody(s, '      ')}      [key: string]: any;\n    }\n`;
  } else {
    types += `    type ${typeNames.get(name)} = ${tsType(s, '    ')};\n`;
  }
}

// ---- Methods: request/response types and the namespace tree
let shapes = '';
const CALL = Symbol('call');
const tree = {};
const NS_DOC = Symbol('doc');
const methodCount = ref.methods.length;
for (const m of ref.methods) {
  const parts = m.name.split('.');
  const base = pascal(parts);
  const required = Array.isArray(m.requestSchema?.required) ? m.requestSchema.required : [];
  shapes += `    interface ${base}Request {\n${objectBody(m.requestSchema, '      ', true)}    }\n`;
  shapes += `    interface ${base}Response {\n${objectBody(m.responseSchema, '      ')}      [key: string]: any;\n    }\n`;
  let node = tree;
  for (const part of parts) node = node[part] ??= {};
  node[CALL] = { m, base, hasBody: required.length > 0 };
}
// Namespace descriptions document the branches.
for (const [path, text] of Object.entries(ref.namespaces ?? {})) {
  let node = tree;
  for (const part of path.split('.')) node = node?.[part];
  if (node && !node[CALL]) node[NS_DOC] = text;
}

function methodDoc(m, indent) {
  const lines = [m.summary, m.description !== m.summary ? m.description : '', `${m.classification === 'MUTATE' ? 'Changes data (blocked in read-only runs).' : 'Read-only.'} \`autessa.${m.name}\``];
  return doc(lines, indent);
}

function signature(info) {
  return `(body${info.hasBody ? '' : '?'}: Methods.${info.base}Request, options?: CallOptions): Envelope<Methods.${info.base}Response>`;
}

function renderTree(node, indent) {
  let out = '';
  for (const [key, child] of Object.entries(node)) {
    const call = child[CALL];
    const members = Object.keys(child);
    if (call && members.length === 0) {
      out += methodDoc(call.m, indent);
      out += `${indent}${propKey(key)}${signature(call)};
`;
    } else {
      out += doc([child[NS_DOC]], indent);
      out += doc([child[NS_DOC]], indent);
      out += `${indent}readonly ${propKey(key)}: {
`;
      if (call) out += methodDoc(call.m, `${indent}  `) + `${indent}  ${signature(call)};
`;
      out += `${renderTree(child, `${indent}  `)}${indent}};
`;
    }
  }
  return out;
}

const header = `// GENERATED by scripts/generate.mjs from data/sdk-manifest.json. Do not edit by hand.
// ${methodCount} autessa.* methods (the runtime's names, from the platform manifest of ${ref.source.date}), ${Object.keys(ref.types).length} types.
`;

const out = `${header}
/* eslint-disable */
declare namespace AutessaScript {
  /**
   * Every \`autessa.*\` call returns an envelope. Check \`ok\` before using \`data\`.
   *
   *   const { ok, data, errors } = autessa.agents.all({});
   *   if (!ok) { console.error(errors[0]); }
   */
  type Envelope<T> = { ok: true; data: T; errors?: undefined } | { ok: false; data?: T; errors: string[] };

  /** Optional per-call options. */
  interface CallOptions {
    [key: string]: any;
  }

  namespace Types {
${types}  }

  namespace Methods {
${shapes}  }

  /** The \`autessa\` global: the whole SDK tree, one function per method. Calls are synchronous. */
  interface Sdk {
${renderTree(tree, '    ')}  }

  /** Result of an \`api.*\` call after JSON.parse. */
  interface ApiResult {
    statusCode: number;
    body: string;
    headers: Record<string, string>;
    errorCode?: 'SSRF_BLOCKED' | 'SECURITY_ERROR' | 'IO_ERROR' | 'INTERRUPTED' | 'UNKNOWN_ERROR';
    [key: string]: any;
  }

  /** A helper's refusal, after JSON.parse. Branch on \`errorCode\`. */
  interface HelperError {
    error: true;
    errorCode: string;
    errorMessage: string;
    /** notify: true when trying again later may work (throw, so the work item is tried again). */
    retry?: boolean;
  }

  /** One entry of \`notify.targets()\`. */
  interface NotifyTargetInfo {
    name: string;
    description?: string;
    /** The company has set its address. */
    webhookSet: boolean;
    webhookHost?: string;
    /** This tool may send to it. */
    maySend: boolean;
    /** This tool may set, clear and re-key its address. */
    mayChange: boolean;
  }

  /** What \`notify.send\` and \`buckets.sendWebhook\` return, after JSON.parse. */
  type NotifySendResult = { deliveryId: string; queued: true } | { queued: false; skipped: 'NO_URL' } | HelperError;

  /** \`notify.status(deliveryId)\`, after JSON.parse. */
  interface NotifyDelivery {
    id: string;
    status: 'PENDING' | 'SENT' | 'FAILED' | 'DROPPED';
    event: string;
    attempts: number;
    /** The receiver's last HTTP status. */
    lastStatus?: number;
    createdAt: string;
    nextAttemptAt?: string;
    sentAt?: string;
  }

  /** The options of \`queues.headroom\`. */
  interface HeadroomOptions {
    /** A time zone name such as \`America/Chicago\`. Needed with \`overnight\`. */
    timeZone?: string;
    /** From \`startHour\` (0-23) for \`hours\` (0-24), at least \`floor\` calls may start. */
    overnight?: { startHour: number; hours: number; floor: number };
  }

  /** \`queues.headroom\`, after JSON.parse. */
  interface Headroom {
    /** Start at most this many model calls now. */
    calls: number;
    /** false: capacity couldn't be measured, so start one at a time. */
    measured: boolean;
    /** Now is inside the overnight window. */
    overnight: boolean;
    /** The company's share, in calls; -1 when unknown. */
    share: number;
    /** The company's calls running now; -1 when unknown. */
    inFlight: number;
  }

  /** \`files.tables\`, after JSON.parse. */
  interface FileTables {
    /** Each table's rows of cell text. \`page\` is set for a PDF. */
    tables: Array<{ page?: number; rows: string[][] }>;
    /** \`maxRows\` was reached. */
    truncated: boolean;
  }

  /** The request object passed (as JSON text) to \`api.*\`. */
  interface ApiRequest {
    endpoint: string;
    headers?: Record<string, string>;
    body?: any;
    timeoutSeconds?: number;
  }

  /** What \`bank.*\` and \`payments.*\` return, after JSON.parse. Branch on \`code\`, never on \`error\`'s wording. */
  type BankResult<T> =
    | { success: true; data: T }
    | {
        success: false;
        /** CONNECTOR_NOT_FOUND: no such connection, or it isn't shared with the person or app this script runs as. */
        code: 'NOT_ENABLED' | 'NOT_ALLOWED' | 'CONNECTOR_NOT_FOUND' | 'NEEDS_RECONNECT' | 'PENDING_EXPIRATION' | 'NOT_READY' | 'CURSOR_RESET' | 'RATE_LIMITED' | 'UNAVAILABLE' | 'TRANSFER_NOT_ENABLED' | 'DECLINED' | 'BAD_INPUT' | 'BANK_ERROR' | 'NOT_FOUND' | 'INTERNAL_ERROR';
        error: string;
        retryable?: boolean;
        retryAfterSeconds?: number;
      };

  interface BankAccount {
    /** Autessa's account id (\`ba_...\`), used by every other call. */
    accountId: string;
    /** The last 4 digits. */
    mask: string | null;
    name: string | null;
    officialName: string | null;
    type: string | null;
    subtype: string | null;
  }

  interface BankBalance {
    accountId: string;
    mask: string | null;
    currentCents: number | null;
    availableCents: number | null;
    currency: string | null;
  }

  interface BankTransaction {
    transactionId: string;
    accountId: string | null;
    /** Positive is money out of the account. */
    amountCents: number;
    currency: string | null;
    date: string;
    authorizedDate: string | null;
    name: string | null;
    merchantName: string | null;
    pending: boolean;
    category: string | null;
    /** The bank's raw description of the transaction. */
    originalDescription: string | null;
    /** Owner of the account the transaction is on, if the bank reports one. */
    accountOwner: string | null;
    /** Name of the first counterparty (merchant, payer or payee). */
    counterparty: string | null;
  }

  interface BankTransactionsPage {
    added: BankTransaction[];
    modified: BankTransaction[];
    /** Transaction ids. */
    removed: string[];
    /** Keep it, and pass it back as \`cursor\`. */
    nextCursor: string;
    hasMore: boolean;
  }

  /** SENSITIVE: full numbers (bank.authNumbers only). Never send them to a model or a log. */
  interface BankAuthNumbers {
    accountId: string;
    mask: string | null;
    routingNumber: string | null;
    accountNumber: string | null;
    wireRoutingNumber: string | null;
  }

  /** The request of \`payments.debit\`, \`credit\` and \`authorize\`, before JSON.stringify. */
  interface PaymentRequest {
    connectorId: string;
    accountId: string;
    amountCents: number;
    /** Reuse it to retry safely: the same key never moves money twice. 1-128 characters. */
    idempotencyKey: string;
    /** Default ach. */
    network?: 'ach' | 'same-day-ach' | 'rtp';
    /** At most 80 characters. */
    description?: string;
    /** authorize only. */
    direction?: 'DEBIT' | 'CREDIT';
  }

  interface PaymentTransfer {
    transferId: string;
    provider: string;
    direction: 'DEBIT' | 'CREDIT';
    network: string;
    amountCents: number;
    currency: string;
    connectorId: number | string;
    accountId: string;
    description: string | null;
    /** AUTHORIZED, DECLINED, PENDING_FILE, IN_FILE, PENDING, POSTED, SETTLED, FAILED, RETURNED... */
    status: string;
    failureCode: string | null;
    failureReason: string | null;
    expectedOn: string | null;
    createdAt: string | null;
    updatedAt: string | null;
  }
}

/** The Autessa SDK. Every call returns \`{ ok, data, errors }\`. */
declare const autessa: AutessaScript.Sdk;

/** Sets the script's result. Required: a script that never calls setResponse returns nothing. */
declare const response: {
  /** Pass a string; use JSON.stringify for objects. The last call wins. */
  setResponse(value: string | any): void;
  getFinalResponse(): string;
};

/** The script's inputs (\`@@{name}\` arguments and platform values). Read with \`variables.get(name)\`. */
declare const variables: {
  /** The value for \`key\` (a string in tool runs), or null. */
  get(key: string): string | null;
  has(key: string): boolean;
  keys(): string[];
  size(): number;
};

/** Progress messages during streaming runs only. Guard with \`typeof responseStream !== 'undefined'\`. */
declare const responseStream: {
  addStreamMessage(message: string): void;
} | undefined;

/** HTTP requests (the only network access). Pass JSON text of an ApiRequest; returns JSON text of an ApiResult. */
declare const api: {
  get(requestJson: string): string;
  post(requestJson: string, body?: string): string;
  put(requestJson: string, body?: string): string;
  patch(requestJson: string, body?: string): string;
  delete(requestJson: string): string;
};

/** Calls the company's language model. Returns JSON text: { success, id, content, usage? }. */
declare const llm: {
  invoke(systemPrompt: string, userPrompt: string, maxTokens?: number): string;
};

/** Credentials for connectors. Each call returns JSON text. */
declare const connector: {
  getAuth(connectorId: number): string;
  getAccessToken(connectorId: number): string;
  getMetadata(connectorId: number): string;
  listConnectors(): string;
  /**
   * Calls a service through a Custom API connection; Autessa adds the credential. \`requestJson\` is JSON text:
   * \`{ method, path, query, headers, body, timeoutSeconds }\`. Returns \`{ statusCode, headers, body }\`, or
   * \`{ error, errorCode, errorMessage }\`.
   */
  request(connectorId: string, requestJson: string): string;
};

/**
 * The bank connections this script may use, with the same access as \`connector.getAuth\`: the ones the person it runs
 * as owns or has been shared, the ones shared with the app a visitor uses, and the ones shared with the whole company.
 * Find them with \`connector.listConnectors()\` (connectorType \`PLAID_BANK\`). Banks are connected only on the Autessa
 * Connectors tab: there is no link, exchange or token here. Account numbers come back as their last 4 digits, except
 * \`bank.authNumbers\`. Every call is audited. Each call returns JSON text of a \`BankResult\`.
 *
 *   const r = JSON.parse(bank.accounts(connectorId));
 *   if (!r.success) throw new Error(r.code + ': ' + r.error);
 */
declare const bank: {
  /** The connection's accounts. JSON text of \`BankResult<BankAccount[]>\`. */
  accounts(connectorId: string): string;
  /** Balances as of the bank's last refresh; \`live: true\` asks the bank now and is billed per call. \`optionsJson\`: JSON text of \`{ accountIds?: string[], live?: boolean }\`. JSON text of \`BankResult<BankBalance[]>\`. */
  balances(connectorId: string, optionsJson?: string): string;
  /**
   * One page of transactions. \`optionsJson\`: JSON text of \`{ cursor?: string, count?: number }\`
   * (count 1-500, default 100). Keep \`nextCursor\` and pass it back; on \`CURSOR_RESET\` start again without one.
   * JSON text of \`BankResult<BankTransactionsPage>\`.
   */
  transactionsSync(connectorId: string, optionsJson?: string): string;
  /**
   * Match scores only, never the bank's identity data. \`queryJson\`: JSON text of
   * \`{ accountId, legalName?, email?, phone?, address? }\`. JSON text of \`BankResult<{ accountId, scores }>\`.
   */
  identityMatch(connectorId: string, queryJson: string): string;
  /**
   * SENSITIVE: full account and routing numbers of one account. Never send them to a model or a log: mark the tool
   * \`sensitiveOutput\` or \`skipExecutionHistory\` so its results aren't recorded. JSON text of \`BankResult<BankAuthNumbers>\`.
   */
  authNumbers(connectorId: string, accountId: string): string;
};

/**
 * Move money between the company's payments provider and one of the company's OWN connected bank accounts, on a
 * connection this script may use (the same access as \`bank.*\`). Always pass an \`idempotencyKey\`: retrying with the same key never moves money twice. Each call returns
 * JSON text of a \`BankResult\`.
 *
 *   payments.debit(JSON.stringify({ connectorId, accountId: 'ba_...', amountCents: 12500, idempotencyKey: 'inv-1042' }))
 */
declare const payments: {
  /** A decision only, no money moves. \`requestJson\`: a \`PaymentRequest\` plus \`direction: 'DEBIT' | 'CREDIT'\`. JSON text of \`BankResult<PaymentTransfer>\`. */
  authorize(requestJson: string): string;
  /** Pull money from the connected account. \`requestJson\`: JSON text of a \`PaymentRequest\`. JSON text of \`BankResult<PaymentTransfer>\`. */
  debit(requestJson: string): string;
  /** Push money to the connected account. \`requestJson\`: JSON text of a \`PaymentRequest\`. JSON text of \`BankResult<PaymentTransfer>\`. */
  credit(requestJson: string): string;
  /** One transfer's status (on a connection this script may use). JSON text of \`BankResult<PaymentTransfer>\`. */
  status(transferId: string): string;
  /** Status changes of the transfers on connections this script may use, after \`afterId\`. \`optionsJson\`: JSON text of \`{ afterId?: number, limit?: number }\`. JSON text of \`BankResult<{ events, nextAfterId }>\`. */
  events(optionsJson?: string): string;
  /**
   * SENSITIVE: the NACHA file of the connection's pending NACHA transfers. It holds full account numbers.
   * \`requestJson\`: JSON text of \`{ connectorId, effectiveDate?: 'YYYY-MM-DD', originator: {...} }\`. The file is returned
   * to upload to the company's bank, never stored. JSON text of \`BankResult<{ fileId, content, sha256, entryCount,
   * totalDebitCents, totalCreditCents, transferIds }>\`.
   */
  nachaFile(requestJson: string): string;
};

/** Secrets by name. Values are never returned to the script in plain text unless the secret allows it. */
declare const secrets: {
  /** A reference placeholder for the secret, resolved when sent through api.*. */
  ref(name: string, opts?: { encoding?: string; username?: string; [key: string]: any }): string;
  verifyHmacSha256(name: string, message: string, signatureHex: string): boolean;
  signJwtHs256(name: string, header: Record<string, any>, claims: Record<string, any>): string;
};

/** Runs another tool. Returns the tool's result as text. */
declare const tools: {
  invokeById(toolId: string, variablesJson?: string): string;
};

declare const mathUtils: {
  add(a: number | string, b: number | string): number;
  subtract(a: number, b: number): number;
  multiply(a: number, b: number): number;
  divide(a: number, b: number): number;
  power(base: number, exponent: number): number;
  sqrt(value: number): number;
  random(): number;
  randomBetween(min: number, max: number): number;
};

declare const waitUtils: {
  /** Blocks the script. */
  sleep(milliseconds: number): void;
};

/**
 * Signed outbound webhooks to the project's notify targets (\`NotifyTarget\` in the CDK), queued and retried until they are
 * delivered. Only the tools a target lists may use it. Every call takes and returns JSON text; a failure is a
 * \`HelperError\` with \`errorCode: 'NOTIFY_ERROR'\` and \`retry\` (true: throw, so the work item is tried again).
 *
 *   const r = JSON.parse(notify.send('BatchDone', JSON.stringify({ body: { batch: 42 }, key: 'batch-42' })));
 *   if (r.error) throw new Error(r.errorMessage);
 */
declare const notify: {
  /** JSON text of \`NotifyTargetInfo[]\`: the project's targets and what this tool may do with each. */
  targets(): string;
  /**
   * Queues a notice. \`optionsJson\`: JSON text of \`{ body, event?, key? }\`: \`body\` is any JSON (at most 64 KB), \`event\`
   * (default the target's name) up to 64 letters, digits and \`. _ : -\`, and \`key\` queues the same notice once. JSON text of
   * \`NotifySendResult\`: \`{ queued: false, skipped: 'NO_URL' }\` when the company hasn't set the target's address.
   */
  send(target: string, optionsJson: string): string;
  /** One delivery. JSON text of \`NotifyDelivery\`. */
  status(deliveryId: string): string;
  /** Admin tools: sets the target's https address. \`optionsJson\`: JSON text of \`{ url }\`. JSON text of \`{ webhookSet, webhookHost, secret? }\`; the signing secret only the first time. */
  setUrl(target: string, optionsJson: string): string;
  /** Admin tools: removes the address. What is still waiting is dropped, and the secret goes too. */
  clearUrl(target: string): string;
  /** Admin tools: a new signing secret. JSON text of \`{ secret }\`, shown this once. */
  rotateSecret(target: string): string;
};

/**
 * The project's own metrics (\`Metric\` in the CDK). Only names the project declares are kept; any other call returns false
 * (never throws) and notes why in the run's log. Dimensions are \`{ Name: 'short-code' }\`.
 *
 *   metrics.count('RecordsFinished', { Lane: 'long' }, 3);
 */
declare const metrics: {
  /** Adds \`n\` (default 1) to a COUNT metric. */
  count(name: string, dimensions?: Record<string, string> | string | null, n?: number): boolean;
  /** Sets a GAUGE metric for this minute (the last value in the minute wins). */
  gauge(name: string, value: number): boolean;
  gauge(name: string, dimensions: Record<string, string> | string | null, value: number): boolean;
};

/** Work queues. Each call returns JSON text. */
declare const queues: {
  /**
   * How many more model calls this company may start now: the shared spare capacity, never past the company's share, with
   * an optional overnight floor in the company's own time zone. \`optionsJson\`: JSON text of \`HeadroomOptions\`. JSON text
   * of \`Headroom\`, or a \`HelperError\` with \`errorCode: 'HEADROOM_ERROR'\`.
   *
   *   const h = JSON.parse(queues.headroom(JSON.stringify({ timeZone: 'America/Chicago', overnight: { startHour: 22, hours: 8, floor: 4 } })));
   */
  headroom(optionsJson?: string): string;
  [method: string]: (...args: any[]) => string;
};

/** Stored files. Each call returns JSON text. */
declare const files: {
  /**
   * The tables of a stored Word (.docx) or PDF file the caller may read. \`optionsJson\`: JSON text of
   * \`{ pages?: number[] | string, maxRows?: number }\` (\`pages\` like \`'1-3, 7'\`, PDF only; \`maxRows\` default 2,000, at most
   * 20,000, over all tables). A PDF gives the tables drawn with lines. Up to 25 MB, read within a minute. JSON text of
   * \`FileTables\`, or a \`HelperError\`.
   */
  tables(file: string, optionsJson?: string): string;
  [method: string]: (...args: any[]) => string;
};

/** Buckets the company connects (\`BucketFeed\` in the CDK). Each call takes and returns JSON text. */
declare const buckets: {
  /** Adds a bucket. Its options may carry \`webhookUrl\`, the connection's own webhook. */
  connect(feed: string, optionsJson: string): string;
  /** Changes a connection. \`webhookUrl\` sets its webhook; an empty one removes it. */
  update(connectionId: string, optionsJson: string): string;
  /**
   * A notice to the connection's webhook. \`optionsJson\`: JSON text of \`{ body, event?, key? }\`. JSON text of
   * \`NotifySendResult\`; read it later with \`notify.status(deliveryId)\`.
   */
  sendWebhook(connectionId: string, optionsJson: string): string;
  [method: string]: (...args: any[]) => string;
};

`;

writeFileSync(join(pkgDir, 'index.d.ts'), out);
console.log(`Wrote index.d.ts: ${methodCount} methods, ${Object.keys(ref.types).length} types.`);
