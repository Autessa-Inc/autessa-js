import { keyHintFor } from './keys';

/**
 * Every failed call raises an AutessaError (or one of its subclasses), whatever
 * shape the server used for the error body.
 */
export interface AutessaErrorInit {
  status: number;
  code: string;
  message: string;
  requestId?: string | undefined;
  details?: Record<string, unknown> | undefined;
  hint?: string | undefined;
}

export class AutessaError extends Error {
  /** HTTP status. 0 when the request never got a response (network error or timeout). */
  readonly status: number;
  /** Machine-readable code, for example `invalid_api_key` or `NAME_CONFLICT`. */
  readonly code: string;
  /** The `X-Request-Id` response header, when the server sent one. Quote it to support. */
  readonly requestId: string | undefined;
  /** Extra machine-readable facts, such as the original error list. */
  readonly details: Record<string, unknown> | undefined;
  /** A plain-language suggestion for fixing the problem, when there is one. */
  readonly hint: string | undefined;

  constructor(init: AutessaErrorInit) {
    super(init.message);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId;
    this.details = init.details;
    this.hint = init.hint;
  }

  toJSON(): AutessaErrorInit {
    return {
      status: this.status,
      code: this.code,
      message: this.message,
      requestId: this.requestId,
      details: this.details,
      hint: this.hint,
    };
  }
}

/** 401: the key is missing, wrong, expired, or not allowed to use this resource. */
export class AuthError extends AutessaError {}
/** 403: the key is valid but lacks a permission. */
export class PermissionError extends AutessaError {}
/** 404: the resource does not exist (or the key cannot see it). */
export class NotFoundError extends AutessaError {}
/** 400 or 422: the request was rejected as invalid. */
export class ValidationError extends AutessaError {}
/** 429: too many requests. Retried automatically before this is raised. */
export class RateLimitError extends AutessaError {
  /** How long the server asked us to wait, in milliseconds. */
  readonly retryAfterMs: number | undefined;
  constructor(init: AutessaErrorInit & { retryAfterMs?: number | undefined }) {
    super(init);
    this.retryAfterMs = init.retryAfterMs;
  }
}
/** The plain-language next step on every BudgetError. */
export const BUDGET_HINT = 'This account is out of credit. Add credit to the account, then try again.';
/** 402: the account is out of credit. Never retried. */
export class BudgetError extends AutessaError {}
/** 5xx: the server failed. Retried automatically (502, 503, 504) before this is raised. */
export class ServerError extends AutessaError {}
/** The request never got a response: network failure, DNS, or connection reset. */
export class ConnectionError extends AutessaError {}
/** The request took longer than the timeout. */
export class TimeoutError extends AutessaError {}

const DEFAULT_CODES: Record<number, string> = {
  400: 'bad_request',
  402: 'BUDGET_EXCEEDED',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  422: 'unprocessable',
  429: 'rate_limited',
};

/** Body keys that are part of the error envelope itself, not extra details. */
const ENVELOPE_KEYS = new Set(['error', 'errors', 'errorCode', 'errorMessage', 'code', 'message', 'hint', 'status', 'path', 'timestamp', 'deprecationWarnings', 'sessionToken', 'exception']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function messageOf(item: unknown): string | undefined {
  if (typeof item === 'string') return item;
  if (isRecord(item)) return str(item['message']) ?? str(item['errorMessage']) ?? JSON.stringify(item);
  return undefined;
}

/**
 * True for an error body in one of the shapes Autessa's API sends (`{errors:[...]}`,
 * `{errorCode, errorMessage}`, `{error:{...}}` or the framework's `{error: "Forbidden", ...}`), as
 * opposed to an HTML page, plain text, an empty body or a bare `{message}` from something in between.
 */
export function isAutessaErrorBody(body: unknown): boolean {
  if (!isRecord(body)) return false;
  const errors = body['errors'];
  if (Array.isArray(errors) && errors.length > 0) return true;
  if (typeof body['errorCode'] === 'string' || typeof body['errorMessage'] === 'string') return true;
  const nested = body['error'];
  return isRecord(nested) || typeof nested === 'string';
}

export interface ErrorContext {
  status: number;
  body: unknown;
  requestId?: string | undefined;
  path?: string | undefined;
  retryAfterMs?: number | undefined;
}

/**
 * Turns any error body into a typed error. Handles the three shapes the API uses:
 * `{errors:[...]}`, `{errorCode, errorMessage}` and `{error:{code,message,hint,details}}`,
 * plus plain-text bodies.
 */
export function toAutessaError(ctx: ErrorContext): AutessaError {
  const { status, body } = ctx;
  let code: string | undefined;
  let message: string | undefined;
  let hint: string | undefined;
  let details: Record<string, unknown> | undefined;

  if (isRecord(body)) {
    const nested = body['error'];
    if (isRecord(nested)) {
      code = str(nested['code']);
      message = str(nested['message']);
      hint = str(nested['hint']);
      if (isRecord(nested['details'])) details = { ...nested['details'] };
    } else if (typeof nested === 'string' && !message) {
      // Framework default bodies: {status, error: "Unauthorized", message, path}
      message = str(body['message']) ?? nested;
    }
    code = code ?? str(body['errorCode']) ?? str(body['code']);
    message = message ?? str(body['errorMessage']);
    const errors = body['errors'];
    if (Array.isArray(errors) && errors.length > 0) {
      const msgs = errors.map(messageOf).filter((m): m is string => !!m);
      message = message ?? msgs.join('; ');
      details = { ...(details ?? {}), errors };
    }
    message = message ?? str(body['message']);
    hint = hint ?? str(body['hint']);
    // Flat bodies can carry extra facts next to the code (for example `missing` on MISSING_CHUNKS).
    const extras: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) if (!ENVELOPE_KEYS.has(k)) extras[k] = v;
    if (Object.keys(extras).length > 0) details = { ...extras, ...(details ?? {}) };
  } else if (typeof body === 'string' && body.trim()) {
    message = body.trim().slice(0, 2000);
  }

  if (status === 401 && /invalid api key/i.test(message ?? '')) code = code ?? 'invalid_api_key';
  // A key that can't reach this path: say which feature, which key works, and where to set it. The
  // server's own message stays as the error's message. Only when Autessa itself refused the key: an
  // HTML page or a bare body from a proxy, CDN or firewall in between says nothing about the key. Neither does a
  // refused session: that is about the conversation.
  if ((status === 401 || status === 403) && isAutessaErrorBody(body) && !code?.startsWith('SESSION_')) {
    hint = hint ?? keyHintFor(ctx.path, 'reach', message, status);
  }

  if (status === 402) hint = BUDGET_HINT;

  const init: AutessaErrorInit = {
    status,
    code: code ?? DEFAULT_CODES[status] ?? (status >= 500 ? 'server_error' : `http_${status}`),
    message: message ?? `Request failed with status ${status}`,
    requestId: ctx.requestId,
    details,
    hint,
  };

  if (status === 401) return new AuthError(init);
  if (status === 402) return new BudgetError(init);
  if (status === 403) return new PermissionError(init);
  if (status === 404) return new NotFoundError(init);
  if (status === 400 || status === 422) return new ValidationError(init);
  if (status === 429) return new RateLimitError({ ...init, retryAfterMs: ctx.retryAfterMs });
  if (status >= 500) return new ServerError(init);
  return new AutessaError(init);
}
