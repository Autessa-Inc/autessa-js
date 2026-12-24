import { AutessaError } from './errors';
import { env } from './runtime';

/** The environment variable with extra headers for every API request: a JSON object of header names to values. */
export const EXTRA_HEADERS_ENV = 'AUTESSA_EXTRA_HEADERS';

const EXAMPLE = '{"X-Example": "value"}';
const NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** Printable ASCII on one line, with no space at either end. */
const VALUE = /^[\x21-\x7e](?:[\x20-\x7e\t]*[\x21-\x7e])?$/;
/** Set by the client for each request. An extra one would break the request or change who it signs in as. */
const RESERVED = new Set([
  'authorization', 'connection', 'content-length', 'content-type', 'expect', 'host', 'idempotency-key', 'keep-alive',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-autessa-api-key',
]);

/** Names the header and never its value: the value can be a secret. */
function invalid(message: string): AutessaError {
  return new AutessaError({ status: 0, code: 'invalid_headers', message });
}

function check(headers: unknown, source: string): Record<string, string> {
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    throw invalid(`${source} must be an object of header names to values, like ${EXAMPLE}.`);
  }
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!NAME.test(name)) throw invalid(`${source} has a name that is not a valid header name.`);
    if (RESERVED.has(lower) || lower.startsWith('sec-')) throw invalid(`${source} can't set ${name}.`);
    if (seen.has(lower)) throw invalid(`${source} sets ${name} twice.`);
    if (typeof value !== 'string' || !VALUE.test(value)) {
      throw invalid(`${source}: the value of ${name} must be plain ASCII text on one line, with no space at either end.`);
    }
    seen.add(lower);
    out[name] = value;
  }
  return out;
}

/** The headers in `AUTESSA_EXTRA_HEADERS`, checked. Empty when it isn't set. */
export function extraHeadersFromEnv(environment?: Record<string, string | undefined>): Record<string, string> {
  const text = (environment ? environment[EXTRA_HEADERS_ENV] : env(EXTRA_HEADERS_ENV))?.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The parser's own message quotes the text.
    throw invalid(`${EXTRA_HEADERS_ENV} must be a JSON object of header names to values, like ${EXAMPLE}.`);
  }
  return check(parsed, EXTRA_HEADERS_ENV);
}

/** The environment's extra headers with the client's `headers` option over them. */
export function resolveExtraHeaders(option: Record<string, string> | undefined): Record<string, string> {
  return mergeHeaders(extraHeadersFromEnv(), check(option ?? {}, 'The headers option'));
}

/** One set of headers: a later set replaces an earlier one's header of the same name, in any letter case. */
export function mergeHeaders(...sets: Array<Record<string, string>>): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  for (const set of sets) {
    for (const [name, value] of Object.entries(set)) merged.set(name.toLowerCase(), [name, value]);
  }
  return Object.fromEntries(merged.values());
}
