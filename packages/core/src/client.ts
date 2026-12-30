import {
  AuthError,
  AutessaError,
  ConnectionError,
  TimeoutError,
  toAutessaError,
} from './errors';
import { mergeHeaders, resolveExtraHeaders } from './extraHeaders';
import { keyHintFor } from './keys';
import { env, randomUUID, sleep as defaultSleep } from './runtime';
import { VERSION } from './version';
import { Paginator, type PaginationStyle } from './pagination';
import { bodyBytes, RequestSigningKey, resolveRequestSigningKey } from './requestSigning';

export const DEFAULT_BASE_URL = 'https://api.autessa.com';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 60_000;

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

export interface AutessaClientOptions {
  /** Your key (`<keyId>:<secret>` or a temporary credential). Defaults to env `AUTESSA_API_KEY`. */
  apiKey?: string;
  /** Defaults to env `AUTESSA_BASE_URL`, then `https://api.autessa.com`. */
  baseUrl?: string;
  /** Per-attempt timeout. Default 30 000 ms. */
  timeoutMs?: number;
  /** Total attempts for retryable failures (429, 502, 503, 504, network). Default 5. */
  maxAttempts?: number;
  /** Backoff tuning. */
  retry?: { baseDelayMs?: number; maxDelayMs?: number };
  /** Name of the feature using the client, added to the User-Agent. */
  feature?: string;
  /**
   * Extra headers on every request to Autessa, for example for a proxy in front of it. Added to the ones in env
   * `AUTESSA_EXTRA_HEADERS` (a JSON object of names to values); for the same header, this option wins. They can't set
   * `Authorization` or the headers the client sets for each request, such as `Content-Type`.
   */
  headers?: Record<string, string>;
  /**
   * Signs every request with this `sig-b1` key (RFC 9421, Autessa Identity "Request signatures"): the key's JSON
   * text, the path of a file holding it, or a `RequestSigningKey`. Defaults to env `AUTESSA_REQUEST_SIGNING_KEY`.
   * Unset, requests are sent exactly as before. Register the key's public key for your API key first
   * (`autessa api-keys signing-key`); once registered, Autessa expects every request with that key to be signed.
   */
  requestSigningKey?: RequestSigningKey | string;
  /** A custom fetch (for tests, proxies, or runtimes without a global fetch). */
  fetch?: typeof fetch;
  /** Replaces the wait between retries. Mostly useful in tests. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  method: HttpMethod;
  /** Path starting with `/`, for example `/clients/aaf/inspect`. */
  path: string;
  query?: Record<string, QueryValue>;
  /** JSON body. */
  body?: unknown;
  /** A raw body (bytes, Blob, FormData or text). Takes precedence over `body`. */
  rawBody?: BodyInit;
  /** Content type for `rawBody`. Omit for FormData so the boundary is set for you. */
  contentType?: string;
  headers?: Record<string, string>;
  /**
   * Defaults to a fresh UUIDv4 on every POST; the same key is reused across retries.
   * Pass `false` to send none (the POST is then never retried).
   */
  idempotencyKey?: string | false;
  /** Explicit `?resourceId=`. Added automatically for table, drive and agent paths. */
  resourceId?: string;
  signal?: AbortSignal;
  /** The longest one attempt may take. */
  timeoutMs?: number;
  /** The longest the whole request may take, retries and the waits between them included. Default: no such limit. */
  totalTimeoutMs?: number;
  maxAttempts?: number;
  /**
   * How to read a successful response. Default `json` (empty bodies become `{}`).
   * `auto` reads JSON when the response says it is JSON, and bytes otherwise.
   */
  responseType?: 'json' | 'text' | 'bytes' | 'auto';
}

/** Paths whose calls must carry `?resourceId=` equal to the body's tableId or agentId. */
const RESOURCE_ID_PREFIXES: ReadonlyArray<[string, readonly string[]]> = [
  ['/clients/autessadb-drive/', ['tableId', 'driveId']],
  ['/clients/autessadb/', ['tableId']],
  ['/clients/agents/', ['agentId']],
];

function resourceIdFor(path: string, body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  for (const [prefix, keys] of RESOURCE_ID_PREFIXES) {
    if (!path.startsWith(prefix)) continue;
    for (const k of keys) {
      const v = (body as Record<string, unknown>)[k];
      if (typeof v === 'string' || typeof v === 'number') return String(v);
    }
    return undefined;
  }
  return undefined;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/**
 * The HTTP client every Autessa package uses. You rarely need it directly: pass it
 * to a feature (`new Firewall(client)`) to share one configuration, or call
 * `client.request()` for endpoints without a wrapper.
 */
export class AutessaClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly feature: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly extraHeaders: Record<string, string>;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly signingKey: Promise<RequestSigningKey> | undefined;
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: AutessaClientOptions = {}) {
    this.apiKey = options.apiKey ?? env('AUTESSA_API_KEY');
    this.baseUrl = (options.baseUrl ?? env('AUTESSA_BASE_URL') ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.baseDelayMs = options.retry?.baseDelayMs ?? 500;
    this.maxDelayMs = options.retry?.maxDelayMs ?? 8_000;
    this.feature = options.feature;
    this.extraHeaders = resolveExtraHeaders(options.headers);
    this.fetchImpl = options.fetch;
    this.signingKey = resolveRequestSigningKey(options.requestSigningKey);
    // A bad key is reported by the first request; don't let it surface as an unhandled rejection before then.
    this.signingKey?.catch(() => undefined);
    this.sleepImpl = options.sleep ? (ms) => options.sleep!(ms) : defaultSleep;
  }

  /** The User-Agent this client sends. */
  get userAgent(): string {
    return `autessa-js/${VERSION}${this.feature ? ` (${this.feature})` : ''}`;
  }

  /** True when a key was given or found in the environment. */
  get hasApiKey(): boolean {
    return !!this.apiKey;
  }

  /** A copy of this client for another feature (same key, base URL and retry settings). */
  withFeature(feature: string): AutessaClient {
    const c = Object.create(AutessaClient.prototype) as AutessaClient;
    Object.assign(c, this, { feature });
    return c;
  }

  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(this.baseUrl + (path.startsWith('/') ? path : `/${path}`));
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    return url.toString();
  }

  private backoff(attempt: number): number {
    const exp = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** (attempt - 1));
    return Math.floor(exp / 2 + Math.random() * (exp / 2));
  }

  /** Sends one request with retries and returns the parsed body. Throws AutessaError on failure. */
  async request<T = unknown>(opts: RequestOptions): Promise<T> {
    if (!this.apiKey) {
      throw new AuthError({
        status: 401,
        code: 'missing_api_key',
        message: 'No API key. Set AUTESSA_API_KEY or pass { apiKey } to the client.',
        hint: keyHintFor(opts.path, 'missing'),
      });
    }
    const fetchFn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      throw new AutessaError({ status: 0, code: 'no_fetch', message: 'No fetch available. Pass { fetch } to the client.' });
    }

    const method = opts.method;
    const query: Record<string, QueryValue> = { ...(opts.query ?? {}) };
    const resourceId = opts.resourceId ?? resourceIdFor(opts.path, opts.body);
    if (resourceId !== undefined && query['resourceId'] === undefined) query['resourceId'] = resourceId;
    const url = this.buildUrl(opts.path, query);

    const headers = mergeHeaders(
      { Accept: 'application/json', 'User-Agent': this.userAgent },
      this.extraHeaders,
      opts.headers ?? {},
      { Authorization: this.apiKey },
    );
    let body: BodyInit | undefined;
    if (opts.rawBody !== undefined) {
      body = opts.rawBody;
      if (opts.contentType) headers['Content-Type'] = opts.contentType;
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['Content-Type'] = 'application/json';
    }
    if (method === 'POST' || method === 'PATCH') {
      const hasKey = Object.keys(headers).some((h) => h.toLowerCase() === 'idempotency-key');
      if (!hasKey && opts.idempotencyKey !== false) {
        headers['Idempotency-Key'] = opts.idempotencyKey ?? (await randomUUID());
      }
    }
    let signer: RequestSigningKey | undefined;
    if (this.signingKey) {
      try {
        signer = await this.signingKey;
      } catch (err) {
        throw new AutessaError({
          status: 0,
          code: 'invalid_signing_key',
          message: `The request signing key could not be loaded: ${(err as Error)?.message ?? String(err)}`,
        });
      }
      // Signing covers the exact bytes sent, so send those bytes (with the type fetch would have given them).
      const { bytes, contentType } = await bodyBytes(body);
      if (body !== undefined) body = bytes as BodyInit;
      if (contentType && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
        headers['Content-Type'] = contentType;
      }
    }
    const sentBytes = signer ? ((body as Uint8Array | undefined) ?? new Uint8Array(0)) : undefined;
    const retrySafe =
      method === 'GET' ||
      method === 'PUT' ||
      method === 'DELETE' ||
      Object.keys(headers).some((h) => h.toLowerCase() === 'idempotency-key');

    const maxAttempts = Math.max(1, opts.maxAttempts ?? this.maxAttempts);
    const ends = opts.totalTimeoutMs === undefined ? Infinity : Date.now() + opts.totalTimeoutMs;
    /** Whether there is time left to try again after waiting this long. */
    const leaves = (waitMs: number): boolean => Date.now() + waitMs < ends;

    for (let attempt = 1; ; attempt++) {
      const controller = new AbortController();
      const onAbort = (): void => controller.abort(opts.signal?.reason);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      let timedOut = false;
      const timeoutMs = Math.max(0, Math.min(opts.timeoutMs ?? this.timeoutMs, ends - Date.now()));
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      // A fresh signature (nonce, created) on every attempt: the server refuses a reused nonce.
      let sendHeaders = headers;
      if (signer) {
        try {
          sendHeaders = mergeHeaders(headers, await signer.signRequest({ method, url, body: sentBytes! }));
        } catch (err) {
          clearTimeout(timer);
          opts.signal?.removeEventListener('abort', onAbort);
          throw new AutessaError({
            status: 0,
            code: 'signing_failed',
            message: `Could not sign the request: ${(err as Error)?.message ?? String(err)}`,
          });
        }
      }
      let res: Response;
      try {
        res = await fetchFn(url, { method, headers: sendHeaders, body: body ?? null, signal: controller.signal });
      } catch (err) {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        if (opts.signal?.aborted) throw err;
        const wait = this.backoff(attempt);
        if (retrySafe && attempt < maxAttempts && leaves(wait)) {
          await this.sleepImpl(wait, opts.signal);
          continue;
        }
        if (timedOut) {
          throw new TimeoutError({
            status: 0,
            code: 'timeout',
            message: `Request timed out after ${opts.totalTimeoutMs ?? timeoutMs} ms (${method} ${opts.path}).`,
          });
        }
        throw new ConnectionError({
          status: 0,
          code: 'connection_error',
          message: `Could not reach ${this.baseUrl}: ${(err as Error)?.message ?? String(err)}`,
        });
      }

      // Read the body while the timeout still applies, then stop the timer.
      let payload: unknown;
      let readError: unknown;
      try {
        payload = await readBody(res, res.ok ? opts.responseType ?? 'json' : 'json');
      } catch (err) {
        readError = err;
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      }
      const requestId = res.headers.get('x-request-id') ?? undefined;

      if (res.ok) {
        if (readError) {
          throw new AutessaError({
            status: res.status,
            code: 'invalid_response',
            message: `Could not read the response: ${(readError as Error)?.message ?? String(readError)}`,
            requestId,
          });
        }
        return payload as T;
      }

      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      const wait = retryAfterMs !== undefined ? Math.min(retryAfterMs, MAX_RETRY_AFTER_MS) : this.backoff(attempt);
      if (RETRY_STATUSES.has(res.status) && retrySafe && attempt < maxAttempts && leaves(wait)) {
        await this.sleepImpl(wait, opts.signal);
        continue;
      }
      throw toAutessaError({ status: res.status, body: payload, requestId, path: opts.path, retryAfterMs });
    }
  }

  get<T = unknown>(path: string, query?: Record<string, QueryValue>, extra?: Partial<RequestOptions>): Promise<T> {
    return this.request<T>({ ...extra, method: 'GET', path, ...(query ? { query } : {}) });
  }

  post<T = unknown>(path: string, body?: unknown, extra?: Partial<RequestOptions>): Promise<T> {
    return this.request<T>({ ...extra, method: 'POST', path, body });
  }

  put<T = unknown>(path: string, body?: unknown, extra?: Partial<RequestOptions>): Promise<T> {
    return this.request<T>({ ...extra, method: 'PUT', path, body });
  }

  delete<T = unknown>(path: string, query?: Record<string, QueryValue>, extra?: Partial<RequestOptions>): Promise<T> {
    return this.request<T>({ ...extra, method: 'DELETE', path, ...(query ? { query } : {}) });
  }

  /**
   * Iterates every item across pages, whichever pagination style the endpoint uses.
   * The style is detected from the first response unless you pass one.
   *
   *   for await (const job of client.paginate({ method: 'GET', path: '/clients/call-redaction/jobs' })) { ... }
   */
  paginate<T = unknown>(opts: RequestOptions, style?: PaginationStyle): Paginator<T> {
    return new Paginator<T>(this, opts, style);
  }
}

async function readBody(res: Response, type: 'json' | 'text' | 'bytes' | 'auto'): Promise<unknown> {
  if (type === 'auto') type = /json/i.test(res.headers.get('content-type') ?? '') ? 'json' : 'bytes';
  if (type === 'bytes') return new Uint8Array(await res.arrayBuffer());
  const text = await res.text();
  if (type === 'text') return text;
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (res.ok) throw new Error('Response was not valid JSON');
    return text;
  }
}

/** Accepts a client or client options, so every feature can be built either way. */
export type ClientLike = AutessaClient | AutessaClientOptions | undefined;

export function resolveClient(input: ClientLike, feature: string): AutessaClient {
  if (input instanceof AutessaClient) return input.withFeature(feature);
  return new AutessaClient({ ...(input ?? {}), feature });
}
