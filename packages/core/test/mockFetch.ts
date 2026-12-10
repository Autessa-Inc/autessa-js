/**
 * A tiny fetch stand-in for tests. Queue responses, then inspect the recorded calls.
 *
 *   const mock = mockFetch([{ status: 200, json: { ok: true } }]);
 *   const client = new AutessaClient({ apiKey: 'k1:secret', fetch: mock.fetch, sleep: async () => {} });
 */
export interface MockResponse {
  status?: number;
  json?: unknown;
  text?: string;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  /** Throw this instead of responding (simulates a network failure). */
  error?: Error;
}

export interface RecordedCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: BodyInit | null | undefined;
}

export type Responder = MockResponse | ((call: RecordedCall) => MockResponse | Promise<MockResponse>);

export function mockFetch(responses: Responder[] | ((call: RecordedCall) => MockResponse | Promise<MockResponse>)) {
  const calls: RecordedCall[] = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    let body: unknown = undefined;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else {
      body = init?.body;
    }
    const call: RecordedCall = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers,
      body,
      rawBody: init?.body,
    };
    calls.push(call);
    let r: Responder | undefined;
    if (queue) {
      r = queue.shift();
      if (!r) throw new Error(`Unexpected request: ${call.method} ${call.url}`);
    } else {
      r = responses as Responder;
    }
    const res = typeof r === 'function' ? await r(call) : r;
    if (res.error) throw res.error;
    const h = new Headers(res.headers ?? {});
    let payload: BodyInit | null = null;
    if (res.bytes) payload = res.bytes as unknown as BodyInit;
    else if (res.text !== undefined) payload = res.text;
    else if (res.json !== undefined) {
      payload = JSON.stringify(res.json);
      if (!h.has('content-type')) h.set('content-type', 'application/json');
    }
    return new Response(payload, { status: res.status ?? 200, headers: h });
  };
  return { fetch: fetchFn as typeof fetch, calls };
}

export const TEST_KEY = 'key_test:secret_test';
export const noSleep = async (): Promise<void> => {};
