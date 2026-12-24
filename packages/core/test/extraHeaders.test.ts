import { afterEach, describe, expect, it } from 'vitest';
import { AutessaClient, AutessaError, EXTRA_HEADERS_ENV, extraHeadersFromEnv, mergeHeaders } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from './mockFetch';

afterEach(() => {
  delete process.env[EXTRA_HEADERS_ENV];
});

/** Same cases in the Python and Java SDKs. */
const REFUSED = [
  'secret',
  '["secret"]',
  '"secret"',
  'null',
  '{"X-A": "secret"',
  '{"X A": "secret"}',
  '{"X-A\\r\\nX-B": "secret"}',
  '{"": "secret"}',
  '{"X-A": "secret\\r\\nAuthorization: x"}',
  '{"X-A": "secret\\n"}',
  '{"X-A": "secr\\u0000et"}',
  '{"X-A": " secret"}',
  '{"X-A": ""}',
  '{"X-A": ["secret"]}',
  '{"X-A": 1}',
  '{"X-A": "secr\\u00e9t"}',
  '{"X-A": "secret", "x-a": "secret"}',
  '{"authorization": "secret"}',
  '{"Proxy-Authorization": "secret"}',
  '{"Host": "secret"}',
  '{"Content-Type": "secret"}',
  '{"Content-Length": "secret"}',
  '{"Transfer-Encoding": "secret"}',
  '{"Idempotency-Key": "secret"}',
  '{"X-Autessa-Api-Key": "secret"}',
  '{"Sec-WebSocket-Key": "secret"}',
];

describe('extra headers', () => {
  it('reads a JSON object of names to values', () => {
    expect(extraHeadersFromEnv({})).toEqual({});
    expect(extraHeadersFromEnv({ [EXTRA_HEADERS_ENV]: '  ' })).toEqual({});
    expect(extraHeadersFromEnv({ [EXTRA_HEADERS_ENV]: '{"X-Example": "a b", "x-two": "2"}' })).toEqual({ 'X-Example': 'a b', 'x-two': '2' });
  });

  it.each(REFUSED)('refuses %s without showing the value', (text) => {
    process.env[EXTRA_HEADERS_ENV] = text;
    let error: AutessaError | undefined;
    try {
      new AutessaClient({ apiKey: TEST_KEY });
    } catch (e) {
      error = e as AutessaError;
    }
    expect(error).toBeInstanceOf(AutessaError);
    expect(error!.code).toBe('invalid_headers');
    expect(error!.message).toContain(EXTRA_HEADERS_ENV);
    expect(JSON.stringify(error) + error!.stack).not.toMatch(/secr/);
  });

  it('checks the option the same way', () => {
    const refused: Array<Record<string, string>> = [{ Authorization: 'secret' }, { 'X-A': 'secret\r\nX-B: 1' }];
    for (const headers of refused) {
      expect(() => new AutessaClient({ apiKey: TEST_KEY, headers })).toThrow(/^The headers option((?!secret).)*$/);
    }
  });

  it('sends them on every request and retry, the option over the environment, and the key stays', async () => {
    process.env[EXTRA_HEADERS_ENV] = '{"X-Example": "env", "X-Env": "1"}';
    const mock = mockFetch([{ status: 503 }, { json: {} }, { json: {} }]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep, headers: { 'x-example': 'option' } }).withFeature('rag');
    await c.get('/clients/a');
    await c.post('/clients/b', {}, { headers: { 'X-EXAMPLE': 'request', authorization: 'other' } });
    expect(mock.calls.map((x) => x.headers['x-example'])).toEqual(['option', 'option', 'request']);
    for (const call of mock.calls) {
      expect(call.headers['x-env']).toBe('1');
      expect(call.headers['authorization']).toBe(TEST_KEY);
    }
  });

  it('merges by name in any letter case', () => {
    expect(mergeHeaders({ 'X-A': '1', b: '2' }, { 'x-a': '3' })).toEqual({ 'x-a': '3', b: '2' });
  });
});
