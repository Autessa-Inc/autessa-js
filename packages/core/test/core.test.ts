import { describe, expect, it } from 'vitest';
import {
  AutessaClient,
  AuthError,
  BudgetError,
  ConnectionError,
  NotFoundError,
  PermissionError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ToolError,
  ValidationError,
  VERSION,
  invokeAgentTool,
  listAgentTools,
  pollUntil,
  signWebhook,
  verifyWebhook,
  toAutessaError,
} from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from './mockFetch';

function client(mock: ReturnType<typeof mockFetch>, extra: Record<string, unknown> = {}) {
  return new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep, ...extra });
}

describe('AutessaClient basics', () => {
  it('reads the firewall config of an agent that nobody saved one for, and words from a newer server', async () => {
    const config = {
      autessaAgentId: 'a1', settings: {}, effective: { status: 'OFF' }, version: 0,
      companyVerificationMethods: ['AUTHENTICATOR_CODE', 'BY_LETTER'], warnings: [{ code: 'NEW_ONE' }], later: 1,
    };
    const res = await client(mockFetch([{ json: { config } }])).post('/clients/aaf/configs/get', { autessaAgentId: 'a1' });
    expect(res).toEqual({ config });
  });

  it('sends the key as-is with no Bearer prefix, a JSON body and a user agent', async () => {
    const mock = mockFetch([{ json: { action: 'ALLOW' } }]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, feature: 'firewall' });
    const res = await c.post('/clients/aaf/inspect', { sessionId: 's1', phase: 'USER_INPUT', text: 'hi' });
    expect(res).toEqual({ action: 'ALLOW' });
    const call = mock.calls[0]!;
    expect(call.url.toString()).toBe('https://api.autessa.com/clients/aaf/inspect');
    expect(call.headers['authorization']).toBe(TEST_KEY);
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['user-agent']).toBe(`autessa-js/${VERSION} (firewall)`);
    expect(call.body).toEqual({ sessionId: 's1', phase: 'USER_INPUT', text: 'hi' });
  });

  it('reads the key and base URL from the environment', async () => {
    process.env['AUTESSA_API_KEY'] = 'env_key:env_secret';
    process.env['AUTESSA_BASE_URL'] = 'https://example.test/';
    try {
      const mock = mockFetch([{ json: {} }]);
      const c = new AutessaClient({ fetch: mock.fetch });
      await c.get('/clients/aaf/events');
      expect(mock.calls[0]!.url.origin).toBe('https://example.test');
      expect(mock.calls[0]!.headers['authorization']).toBe('env_key:env_secret');
    } finally {
      delete process.env['AUTESSA_API_KEY'];
      delete process.env['AUTESSA_BASE_URL'];
    }
  });

  it('fails fast with a clear error when no key is set', async () => {
    const c = new AutessaClient({ fetch: mockFetch([]).fetch });
    await expect(c.get('/x')).rejects.toMatchObject({ name: 'AuthError', code: 'missing_api_key' });
  });

  it('adds an Idempotency-Key UUID to every POST, and none to GET', async () => {
    const mock = mockFetch([{ json: {} }, { json: {} }]);
    const c = client(mock);
    await c.post('/clients/aaf/inspect', {});
    await c.get('/clients/aaf/events');
    expect(mock.calls[0]!.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(mock.calls[1]!.headers['idempotency-key']).toBeUndefined();
  });

  it('injects resourceId from tableId / agentId on table, drive and agent paths', async () => {
    const mock = mockFetch([{ json: {} }, { json: {} }, { json: {} }, { json: {} }]);
    const c = client(mock);
    await c.post('/clients/autessadb/query', { tableId: 'tbl1' });
    await c.post('/clients/autessadb-drive/read', { tableId: 'drv1', path: '/a.txt' });
    await c.post('/clients/agents/execute', { agentId: 'agt1', conversationId: 'c' });
    await c.post('/clients/aaf/inspect', { tableId: 'ignored' });
    expect(mock.calls[0]!.url.searchParams.get('resourceId')).toBe('tbl1');
    expect(mock.calls[1]!.url.searchParams.get('resourceId')).toBe('drv1');
    expect(mock.calls[2]!.url.searchParams.get('resourceId')).toBe('agt1');
    expect(mock.calls[3]!.url.searchParams.get('resourceId')).toBeNull();
  });

  it('serializes query arrays as comma lists and skips undefined', async () => {
    const mock = mockFetch([{ json: {} }]);
    await client(mock).get('/clients/deploy/files/missing', { hashes: ['a', 'b'], skip: undefined });
    expect(mock.calls[0]!.url.search).toBe('?hashes=a%2Cb');
  });
});

describe('retries', () => {
  it('retries 429/502/503/504 with the same Idempotency-Key', async () => {
    const mock = mockFetch([{ status: 429 }, { status: 502 }, { status: 503 }, { status: 504 }, { json: { ok: 1 } }]);
    const res = await client(mock).post('/clients/aaf/inspect', {});
    expect(res).toEqual({ ok: 1 });
    expect(mock.calls).toHaveLength(5);
    const keys = new Set(mock.calls.map((c) => c.headers['idempotency-key']));
    expect(keys.size).toBe(1);
  });

  it('stops after 5 attempts by default and raises the last error', async () => {
    const mock = mockFetch(Array.from({ length: 5 }, () => ({ status: 503, json: { errors: ['busy'] } })));
    await expect(client(mock).get('/x')).rejects.toBeInstanceOf(ServerError);
    expect(mock.calls).toHaveLength(5);
  });

  it('honors Retry-After (seconds)', async () => {
    const waits: number[] = [];
    const mock = mockFetch([{ status: 429, headers: { 'retry-after': '3' } }, { json: {} }]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: async (ms) => void waits.push(ms) });
    await c.get('/x');
    expect(waits).toEqual([3000]);
  });

  it('honors Retry-After (HTTP date)', async () => {
    const waits: number[] = [];
    const date = new Date(Date.now() + 5000).toUTCString();
    const mock = mockFetch([{ status: 503, headers: { 'retry-after': date } }, { json: {} }]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: async (ms) => void waits.push(ms) });
    await c.get('/x');
    expect(waits[0]).toBeGreaterThan(2000);
    expect(waits[0]).toBeLessThanOrEqual(5000);
  });

  it('uses exponential backoff with jitter when there is no Retry-After', async () => {
    const waits: number[] = [];
    const mock = mockFetch([{ status: 502 }, { status: 502 }, { status: 502 }, { json: {} }]);
    const c = new AutessaClient({
      apiKey: TEST_KEY,
      fetch: mock.fetch,
      retry: { baseDelayMs: 100, maxDelayMs: 300 },
      sleep: async (ms) => void waits.push(ms),
    });
    await c.get('/x');
    expect(waits).toHaveLength(3);
    expect(waits[0]).toBeGreaterThanOrEqual(50);
    expect(waits[0]).toBeLessThanOrEqual(100);
    expect(waits[1]).toBeGreaterThanOrEqual(100);
    expect(waits[1]).toBeLessThanOrEqual(200);
    expect(waits[2]).toBeLessThanOrEqual(300);
  });

  it('never retries a POST without an Idempotency-Key', async () => {
    const mock = mockFetch([{ status: 503 }]);
    await expect(client(mock).request({ method: 'POST', path: '/x', body: {}, idempotencyKey: false })).rejects.toBeInstanceOf(ServerError);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.headers['idempotency-key']).toBeUndefined();
  });

  it('uses a caller-supplied Idempotency-Key', async () => {
    const mock = mockFetch([{ status: 503 }, { json: {} }]);
    await client(mock).request({ method: 'POST', path: '/x', body: {}, idempotencyKey: 'fixed-key' });
    expect(mock.calls.map((c) => c.headers['idempotency-key'])).toEqual(['fixed-key', 'fixed-key']);
  });

  it('does not retry 400/401/403/404/500', async () => {
    for (const status of [400, 401, 403, 404, 500]) {
      const mock = mockFetch([{ status, json: { errors: ['nope'] } }]);
      await expect(client(mock).get('/x')).rejects.toBeDefined();
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('retries network errors, then raises ConnectionError', async () => {
    const mock = mockFetch([{ error: new TypeError('fetch failed') }, { error: new TypeError('fetch failed') }]);
    await expect(client(mock, { maxAttempts: 2 }).get('/x')).rejects.toBeInstanceOf(ConnectionError);
    expect(mock.calls).toHaveLength(2);
  });

  it('raises TimeoutError when the request exceeds the timeout', async () => {
    const slow = (async (_u: unknown, init?: RequestInit) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      })) as unknown as typeof fetch;
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: slow, timeoutMs: 20, maxAttempts: 1 });
    await expect(c.get('/x')).rejects.toBeInstanceOf(TimeoutError);
  });

  it('totalTimeoutMs covers every attempt and the waits between them', async () => {
    let sent = 0;
    const silent = (async (_u: unknown, init?: RequestInit) => {
      sent++;
      return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    }) as unknown as typeof fetch;
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: silent, timeoutMs: 20, retry: { baseDelayMs: 2 }, maxAttempts: 100 });
    const from = Date.now();
    await expect(c.request({ method: 'GET', path: '/x', totalTimeoutMs: 100 })).rejects.toThrow('Request timed out after 100 ms');
    expect(Date.now() - from).toBeLessThan(1000);
    expect(sent).toBeGreaterThan(1);
  });

  it('gives up with the last answer when there is no time left to wait for another', async () => {
    const mock = mockFetch([{ status: 503, json: { errors: ['busy'] }, headers: { 'retry-after': '20' } }]);
    const waited: number[] = [];
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: async (ms) => void waited.push(ms) });
    await expect(c.request({ method: 'GET', path: '/x', totalTimeoutMs: 5000 })).rejects.toMatchObject({ status: 503, message: 'busy' });
    expect(waited).toEqual([]);
  });
});

describe('error normalization', () => {
  it('normalizes {errors:[...]}', async () => {
    const mock = mockFetch([{ status: 400, json: { errors: ['tableId is required', 'query is required'] }, headers: { 'x-request-id': 'req-1' } }]);
    const err: any = await client(mock).post('/clients/aaf/inspect', {}).catch((e: any) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ status: 400, code: 'bad_request', message: 'tableId is required; query is required', requestId: 'req-1' });
    expect(err.details.errors).toHaveLength(2);
  });

  it('normalizes {errorCode, errorMessage} (call redaction)', async () => {
    const mock = mockFetch([{ status: 404, json: { errorCode: 'ITEM_NOT_FOUND', errorMessage: 'No such item' } }]);
    const err: any = await client(mock).get('/clients/call-redaction/items/x').catch((e: any) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(err).toMatchObject({ code: 'ITEM_NOT_FOUND', message: 'No such item' });
  });

  it('normalizes {error:{code,message,hint,details}}', async () => {
    const mock = mockFetch([{ status: 403, json: { error: { code: 'PHONE_MANAGE_REQUIRED', message: 'Missing permission', hint: 'Ask an admin', details: { permission: 'PHONE_MANAGE' } } } }]);
    const err: any = await client(mock).get('/clients/phone/numbers').catch((e: any) => e);
    expect(err).toBeInstanceOf(PermissionError);
    expect(err).toMatchObject({ code: 'PHONE_MANAGE_REQUIRED', message: 'Missing permission', hint: 'Ask an admin', details: { permission: 'PHONE_MANAGE' } });
  });

  it('maps 401 "Invalid API Key" on table paths to AuthError with a key hint, keeping the server message', async () => {
    const mock = mockFetch([{ status: 401, json: { errors: ['Invalid API Key'] } }]);
    const err: any = await client(mock).post('/clients/autessadb/query', { tableId: 't' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe('invalid_api_key');
    expect(err.message).toBe('Invalid API Key');
    expect(err.hint).toMatch(/^This key can't search or read this table \(RAG \(tables\)\)\./);
    expect(err.hint).toMatch(/reaches only the tables you can open/);
    expect(err.hint).toMatch(/AUTESSA_API_KEY/);
  });

  it('adds the key hint to a 403, and a server hint wins', async () => {
    const mock = mockFetch([{ status: 403, json: { errors: ['Forbidden'] } }, { status: 403, json: { error: { message: 'No', hint: 'Ask an admin' } } }]);
    const a: any = await client(mock).post('/clients/phone/numbers/search', {}).catch((e: any) => e);
    expect(a).toBeInstanceOf(PermissionError);
    expect(a.message).toBe('Forbidden');
    expect(a.hint).toMatch(/Phone numbers permission/);
    const b: any = await client(mock).post('/clients/phone/numbers/search', {}).catch((e: any) => e);
    expect(b.hint).toBe('Ask an admin');
  });

  it('a missing key names the feature and where to get one', async () => {
    const c = new AutessaClient({ apiKey: '', fetch: mockFetch([]).fetch });
    const err: any = await c.post('/clients/aaf/inspect', {}).catch((e: any) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.code).toBe('missing_api_key');
    expect(err.hint).toMatch(/^Firewall needs a key\. Developer keys/);
    expect(err.hint).toMatch(/builder\.autessa\.com\/get-api-key/);
  });

  it('handles plain-text and framework default bodies', () => {
    expect(toAutessaError({ status: 502, body: 'Bad gateway' }).message).toBe('Bad gateway');
    const e = toAutessaError({ status: 401, body: { status: 401, error: 'Unauthorized', message: 'Full authentication is required', path: '/x' } });
    expect(e).toBeInstanceOf(AuthError);
    expect(e.message).toBe('Full authentication is required');
  });

  it('maps 402 to BudgetError with the server code, the out-of-credit hint, and no retry', async () => {
    const mock = mockFetch([{ status: 402, json: { errorCode: 'OVER_BUDGET', errorMessage: 'Out of credit' }, headers: { 'retry-after': '1' } }]);
    const err: any = await client(mock).post('/clients/call-redaction/items/x/finalize', {}).catch((e: any) => e);
    expect(err).toBeInstanceOf(BudgetError);
    expect(err).toMatchObject({ status: 402, code: 'OVER_BUDGET', message: 'Out of credit' });
    expect(err.hint).toBe('This account is out of credit. Add credit to the account, then try again.');
    expect(mock.calls).toHaveLength(1);
    const plain = toAutessaError({ status: 402, body: {} });
    expect(plain).toBeInstanceOf(BudgetError);
    expect(plain.code).toBe('BUDGET_EXCEEDED');
    const nested = toAutessaError({ status: 402, body: { error: { code: 'BUDGET_EXCEEDED', message: 'No balance', hint: 'other' } } });
    expect(nested.hint).toBe('This account is out of credit. Add credit to the account, then try again.');
  });

  it('maps every status to its subtype', () => {
    expect(toAutessaError({ status: 422, body: {} })).toBeInstanceOf(ValidationError);
    expect(toAutessaError({ status: 429, body: {}, retryAfterMs: 1000 })).toBeInstanceOf(RateLimitError);
    expect((toAutessaError({ status: 429, body: {}, retryAfterMs: 1000 }) as RateLimitError).retryAfterMs).toBe(1000);
    expect(toAutessaError({ status: 409, body: {} }).code).toBe('conflict');
    expect(toAutessaError({ status: 500, body: {} })).toBeInstanceOf(ServerError);
    expect(JSON.parse(JSON.stringify(toAutessaError({ status: 404, body: { errors: ['x'] } })))).toMatchObject({ status: 404, code: 'not_found', message: 'x' });
  });
});

describe('pagination', () => {
  it('follows call-redaction `next` with ?after=', async () => {
    const mock = mockFetch([{ json: { jobs: [{ jobId: 'a' }, { jobId: 'b' }], next: 'tok1' } }, { json: { jobs: [{ jobId: 'c' }], next: null } }]);
    const all = await client(mock).paginate({ method: 'GET', path: '/clients/call-redaction/jobs', query: { limit: 2 } }).toArray();
    expect(all.map((j: any) => j.jobId)).toEqual(['a', 'b', 'c']);
    expect(mock.calls[1]!.url.searchParams.get('after')).toBe('tok1');
    expect(mock.calls[1]!.url.searchParams.get('limit')).toBe('2');
  });

  it('follows evaluation page/pageSize/totalCount', async () => {
    const mock = mockFetch([
      { json: { jobs: [{ jobId: '1' }, { jobId: '2' }], totalCount: 3, page: 0, pageSize: 2 } },
      { json: { jobs: [{ jobId: '3' }], totalCount: 3, page: 1, pageSize: 2 } },
    ]);
    const all = await client(mock).paginate({ method: 'GET', path: '/clients/evaluations/jobs', query: { pageSize: 2 } }).toArray();
    expect(all).toHaveLength(3);
    expect(mock.calls[1]!.url.searchParams.get('page')).toBe('1');
  });

  it('follows AutessaDB/Drive nextCursor + hasMore in the POST body', async () => {
    const mock = mockFetch([
      { json: { rows: [{ id: 1 }], nextCursor: 'c2', hasMore: true } },
      { json: { rows: [{ id: 2 }], nextCursor: null, hasMore: false } },
    ]);
    const all = await client(mock).paginate({ method: 'POST', path: '/clients/autessadb/query', body: { tableId: 't' } }).toArray();
    expect(all).toEqual([{ id: 1 }, { id: 2 }]);
    expect(mock.calls[1]!.body).toEqual({ tableId: 't', cursor: 'c2' });
    expect(mock.calls[1]!.url.searchParams.get('resourceId')).toBe('t');
  });

  it('follows new {items, nextCursor} with ?cursor=', async () => {
    const mock = mockFetch([{ json: { items: [1, 2], nextCursor: 'n' } }, { json: { items: [3] } }]);
    const pages = [];
    for await (const p of client(mock).paginate({ method: 'GET', path: '/clients/phone/numbers' }).pages()) pages.push(p.items);
    expect(pages).toEqual([[1, 2], [3]]);
    expect(mock.calls[1]!.url.searchParams.get('cursor')).toBe('n');
  });

  it('respects toArray max and stops on a repeated token', async () => {
    const mock = mockFetch(() => ({ json: { items: [1, 2], nextCursor: 'same' } }));
    const all = await client(mock).paginate({ method: 'GET', path: '/x' }, { kind: 'cursor' }).toArray();
    expect(all).toEqual([1, 2, 1, 2]);
    const capped = await client(mockFetch(() => ({ json: { items: [1, 2], nextCursor: String(Math.random()) } }))).paginate({ method: 'GET', path: '/x' }).toArray({ max: 5 });
    expect(capped).toHaveLength(5);
  });
});

describe('webhooks', () => {
  const secret = 'whsec_test';
  const body = '{"event":"item.completed","itemId":"itm_1"}';
  it('accepts a valid signature and rejects tampering, wrong secret and stale timestamps', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await signWebhook(body, ts, secret);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await verifyWebhook(body, sig, ts, secret)).toBe(true);
    expect(await verifyWebhook(new TextEncoder().encode(body), sig, ts, secret)).toBe(true);
    expect(await verifyWebhook(body + ' ', sig, ts, secret)).toBe(false);
    expect(await verifyWebhook(body, sig, ts, 'other')).toBe(false);
    expect(await verifyWebhook(body, sig, ts, secret, { now: Date.now() + 301_000 })).toBe(false);
    expect(await verifyWebhook(body, sig, ts, secret, { toleranceSec: 600, now: Date.now() + 301_000 })).toBe(true);
    expect(await verifyWebhook(body, null, ts, secret)).toBe(false);
    expect(await verifyWebhook(body, sig, 'not-a-number', secret)).toBe(false);
    expect(await verifyWebhook(body, `sha256=${'0'.repeat(64)}, ${sig}`, ts, secret)).toBe(true);
  });

  it('matches a known HMAC-SHA256 vector', async () => {
    // HMAC-SHA256("key", "1700000000.hello") computed independently.
    const sig = await signWebhook('hello', '1700000000', 'key');
    const { createHmac } = await import('node:crypto');
    const expected = createHmac('sha256', 'key').update('1700000000.hello').digest('hex');
    expect(sig).toBe(`sha256=${expected}`);
  });
});

describe('agent tools and polling', () => {
  it('lists and invokes agent tools', async () => {
    const mock = mockFetch([
      { json: { tools: [{ name: 'send_sms', description: 'Send an SMS', inputSchema: {}, source: 'BUILTIN' }] } },
      { json: { output: { messageId: 'm1' }, isError: false } },
      { json: { output: 'Number is not SMS capable', isError: true } },
    ]);
    const c = client(mock);
    const tools = await listAgentTools(c, { include: ['builtin'] });
    expect(tools[0]!.name).toBe('send_sms');
    expect(mock.calls[0]!.url.searchParams.get('include')).toBe('builtin');
    expect(await invokeAgentTool(c, 'send_sms', { to: '+15555550100', body: 'hi' }, { sessionId: 's' })).toEqual({ messageId: 'm1' });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/agent-tools/send_sms/invoke');
    expect(mock.calls[1]!.body).toEqual({ input: { to: '+15555550100', body: 'hi' }, sessionId: 's' });
    const err: any = await invokeAgentTool(c, 'send_sms', {}).catch((e: any) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err.message).toBe('Number is not SMS capable');
  });

  it('polls until done and times out', async () => {
    let n = 0;
    const v = await pollUntil(async () => ++n, (x) => x >= 3, { intervalMs: 1, sleep: noSleep });
    expect(v).toBe(3);
    await expect(pollUntil(async () => 0, () => false, { intervalMs: 10, timeoutMs: 5, sleep: noSleep })).rejects.toBeInstanceOf(TimeoutError);
  });
});
