import { describe, expect, it } from 'vitest';
import { AutessaClient, BudgetError, NotFoundError, AutessaError } from '@autessa/core';
import { Agents } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>, upload?: typeof fetch) =>
  new Agents(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }), upload ? { fetch: upload } : {});

const text = (content: string) => ({ output: [{ outputType: 'TEXT', content }], agentId: 'ag_1', agentName: 'Support' });

describe('Agents', () => {
  it('start creates a conversation, then sends the first turn', async () => {
    const mock = mockFetch([{ json: { conversationId: 'cv_1' } }, { json: text('Order A1001 has shipped.') }]);
    const r = await make(mock).start({ agentId: 'ag_1', message: 'Where is A1001?', externalId: 'ticket-9', metadata: { tier: 'gold', seats: 3 } });
    expect(r.conversationId).toBe('cv_1');
    expect(r.reply).toBe('Order A1001 has shipped.');
    expect(r.agentName).toBe('Support');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/agents/execute-create');
    expect(mock.calls[0]!.url.searchParams.get('resourceId')).toBe('ag_1');
    expect(mock.calls[0]!.headers['authorization']).toBe(TEST_KEY);
    const turn = mock.calls[1]!;
    expect(turn.url.pathname).toBe('/clients/agents/execute');
    expect(turn.url.searchParams.get('resourceId')).toBe('ag_1');
    expect(turn.body).toEqual({
      agentId: 'ag_1',
      conversationId: 'cv_1',
      input: [{ inputType: 'TEXT', content: 'Where is A1001?' }],
      environmentVariables: { tier: 'gold', seats: '3', externalId: 'ticket-9' },
    });
  });

  it('says who uses the agent when the conversation starts, and only then', async () => {
    const mock = mockFetch(['cv_1', 'cv_2', 'cv_3', 'cv_4', 'cv_5'].flatMap((conversationId, n) => (n === 0 ? [{ json: { conversationId } }, { json: text('Hi.') }] : [{ json: { conversationId } }])));
    const a = make(mock);
    await a.start({ agentId: 'ag_1', message: 'hi', subjectId: 'customer-42', externalId: 'ticket-9' });
    await a.create('ag_1', { subjectId: 'customer-42' });
    await a.conversation('ag_1', { subjectId: 'customer-42' });
    await a.create('ag_1');
    await a.create('ag_1', { subjectId: undefined });
    const [first, turn, ...rest] = mock.calls.map((c) => c.body as Record<string, unknown>);
    expect(first).toEqual({ agentId: 'ag_1', subjectId: 'customer-42' });
    expect(turn).not.toHaveProperty('subjectId');
    expect(turn!.environmentVariables).toEqual({ externalId: 'ticket-9' });
    expect(rest).toEqual([first, first, { agentId: 'ag_1' }, { agentId: 'ag_1' }]);
  });

  it('send joins every TEXT part, and remembers the agent of a started conversation', async () => {
    const mock = mockFetch([
      { json: { conversationId: 'cv_2' } },
      { json: { output: [{ outputType: 'TEXT', content: 'Hello' }, { outputType: 'AUDIO', base64Audio: 'AAA' }, { outputType: 'TEXT', content: ' there' }] } },
      { json: text('Done.') },
    ]);
    const a = make(mock);
    const c = await a.conversation('ag_2');
    expect(c.id).toBe('cv_2');
    expect(await c.send('hi')).toBe('Hello there');
    expect(c.last?.output).toHaveLength(3);
    const r = await a.send('cv_2', [{ inputType: 'TEXT', content: 'bye' }], { outputMode: 'TEXT' });
    expect(r.reply).toBe('Done.');
    expect((mock.calls[2]!.body as any).executionOutputMode).toBe('TEXT');
    expect(mock.calls[2]!.url.searchParams.get('resourceId')).toBe('ag_2');
  });

  it('says when the firewall blocked the message, or a call waits for a company admin', async () => {
    const firewall = { messageBlocked: true, waitingForApproval: [{ eventId: 'ev_1', toolName: 'refund', since: '2026-12-28T10:00:00Z' }] };
    const r = await make(mockFetch([{ json: { ...text('Sorry.'), firewall } }])).send('cv_1', 'hi', {}, 'ag_1');
    expect(r.firewall).toEqual(firewall);
    expect(await make(mockFetch([{ json: text('Hi.') }])).send('cv_1', 'hi', {}, 'ag_1')).not.toHaveProperty('firewall');
  });

  it('a conversation it did not start needs the agentId', async () => {
    const mock = mockFetch([]);
    await expect(make(mock).send('cv_x', 'hi')).rejects.toThrow(/agentId/);
  });

  it('get, status, close and revive', async () => {
    const mock = mockFetch([
      { json: { conversation: { conversationId: 'cv_3', channel: 'API' } } },
      { json: { conversationId: 'cv_3', status: 'IN_PROGRESS' } },
      { json: {} },
      { json: { conversationId: 'cv_3', status: 'IN_PROGRESS' } },
    ]);
    const a = make(mock);
    expect(await a.get('cv_3', 'ag_3')).toEqual({ conversationId: 'cv_3', channel: 'API' });
    expect(await a.status('cv_3')).toBe('IN_PROGRESS');
    await a.close('cv_3');
    expect(await a.revive('cv_3')).toBe('IN_PROGRESS');
    expect(mock.calls.map((c) => c.url.pathname)).toEqual([
      '/clients/agents/conversation',
      '/clients/agents/conversation-status',
      '/clients/agents/execute-close',
      '/clients/agents/revive-conversation',
    ]);
    for (const c of mock.calls) expect(c.body).toMatchObject({ agentId: 'ag_3', conversationId: 'cv_3' });
  });

  it('uploads to the presigned link with its Content-Type and no key', async () => {
    const mock = mockFetch([
      { json: { uploadUrl: 'https://uploads.example.test/put?sig=1', s3Uri: 's3://example/f.pdf', mimeType: 'application/pdf' } },
      { json: { uploadUrl: 'https://uploads.example.test/put?sig=2', s3Uri: 's3://example/a.wav' } },
    ]);
    const puts: Array<{ url: string; init: RequestInit }> = [];
    const upload = (async (url: string, init: RequestInit) => {
      puts.push({ url, init });
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const a = make(mock, upload);
    expect(await a.uploadFile('ag_4', new Uint8Array([1, 2]), { fileExtension: 'pdf' })).toEqual({ s3Uri: 's3://example/f.pdf', mimeType: 'application/pdf' });
    expect((mock.calls[0]!.body as any).fileExtension).toBe('pdf');
    expect(puts[0]!.url).toBe('https://uploads.example.test/put?sig=1');
    expect(puts[0]!.init.headers).toEqual({ 'Content-Type': 'application/pdf' });
    expect(await a.uploadAudio('ag_4', new Uint8Array([3]), { contentType: 'audio/mpeg' })).toEqual({ s3Uri: 's3://example/a.wav', mimeType: 'audio/mpeg' });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/agents/generate-audio-upload-link');
  });

  it('a refused upload is an error', async () => {
    const mock = mockFetch([{ json: { uploadUrl: 'https://uploads.example.test/x', s3Uri: 's3://e/x' } }]);
    const upload = (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch;
    await expect(make(mock, upload).uploadImage('ag_5', new Uint8Array([1]))).rejects.toMatchObject({ status: 403, code: 'upload_failed' });
  });

  it('errors: 404, a 200 with errors, and a billing stop', async () => {
    const nf = mockFetch([{ status: 404, json: { errors: ['No such agent'] } }]);
    await expect(make(nf).create('ag_x')).rejects.toBeInstanceOf(NotFoundError);
    const soft = mockFetch([{ json: { conversationId: 'cv' } }, { json: { errors: ['Agent is not published'] } }]);
    await expect(make(soft).start({ agentId: 'ag', message: 'hi' })).rejects.toThrow(/not published/);
    const stop = mockFetch([{ json: { billingStop: { reason: 'OUT_OF_CREDIT', message: 'No credit left.' } } }]);
    const err = await make(stop).create('ag').catch((e) => e);
    expect(err).toBeInstanceOf(BudgetError);
    expect(err.code).toBe('OUT_OF_CREDIT');
  });

  it('retries a 503 on a turn (it carries an Idempotency-Key)', async () => {
    const mock = mockFetch([{ json: { conversationId: 'cv' } }, { status: 503, json: {} }, { json: text('ok') }]);
    const r = await make(mock).start({ agentId: 'ag', message: 'hi' });
    expect(r.reply).toBe('ok');
    expect(mock.calls[1]!.headers['idempotency-key']).toBe(mock.calls[2]!.headers['idempotency-key']);
    expect(AutessaError).toBeDefined();
  });
});
