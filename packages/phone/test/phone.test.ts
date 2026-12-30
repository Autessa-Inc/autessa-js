import { describe, expect, it } from 'vitest';
import { AutessaClient, PermissionError } from '@autessa/core';
import { Phone, parseServerMessage, reply, encodeClientMessage, createMessageHandler, isTransferNotAllowed } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Phone(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

describe('Phone', () => {
  it('listNumbers paginates with ?cursor=', async () => {
    const mock = mockFetch([
      { json: { items: [{ numberId: 'n1', phoneNumber: '+15555550100' }], nextCursor: 'c' } },
      { json: { items: [{ numberId: 'n2', phoneNumber: '+15555550101' }] } },
    ]);
    const all = await make(mock).listNumbers({ limit: 1 }).toArray();
    expect(all.map((n) => n.numberId)).toEqual(['n1', 'n2']);
    expect(mock.calls[1]!.url.searchParams.get('cursor')).toBe('c');
  });

  it('setupAssistant searches, then buys the first number routed to the agent', async () => {
    const mock = mockFetch([
      { json: { available: [{ phoneNumber: '+12065550100', areaCode: '206' }] } },
      { json: { numberId: 'n9', phoneNumber: '+12065550100', routing: { routingType: 'AGENT', agentId: 'agt_1' } } },
    ]);
    const n = await make(mock).setupAssistant({ agentId: 'agt_1', areaCode: '206', greeting: 'Hi, thanks for calling.' });
    expect(n.numberId).toBe('n9');
    expect(mock.calls[0]!.body).toEqual({ country: 'US', areaCode: '206', capabilities: ['VOICE'], limit: 1 });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/phone/numbers/purchase');
    expect(mock.calls[1]!.body).toEqual({
      phoneNumber: '+12065550100',
      routing: { routingType: 'AGENT', agentId: 'agt_1', greeting: 'Hi, thanks for calling.' },
    });
  });

  it('setupAssistant with an external agent and validation errors', async () => {
    const mock = mockFetch([{ json: { available: [{ phoneNumber: '+15555550199' }] } }, { json: { numberId: 'n1', phoneNumber: '+15555550199' } }]);
    await make(mock).setupAssistant({ externalAgent: { url: 'wss://agent.example.test/ws', mode: 'TEXT' } });
    expect((mock.calls[1]!.body as any).routing).toEqual({ routingType: 'EXTERNAL_AGENT', externalAgent: { url: 'wss://agent.example.test/ws', mode: 'TEXT' } });
    await expect(make(mockFetch([])).setupAssistant({})).rejects.toThrow(/exactly one/);
    await expect(make(mockFetch([{ json: { available: [] } }])).setupAssistant({ agentId: 'a', areaCode: '999' })).rejects.toThrow(/No numbers available in area code 999/);
  });

  it('connectExternalAgent posts EXTERNAL_AGENT routing and requires wss://', async () => {
    const mock = mockFetch([{ json: { numberId: 'n1', phoneNumber: '+15555550100' } }]);
    await make(mock).connectExternalAgent({ numberId: 'n1', url: 'wss://agent.example.test/ws', mode: 'AUDIO', firewallId: 'fw_support', redactAfterCall: true });
    expect(mock.calls[0]!.url.pathname).toBe('/clients/phone/numbers/n1/routing');
    expect(mock.calls[0]!.body).toEqual({
      routingType: 'EXTERNAL_AGENT',
      externalAgent: { url: 'wss://agent.example.test/ws', mode: 'AUDIO', firewallId: 'fw_support', redactAfterCall: true },
    });
    await expect(make(mockFetch([])).connectExternalAgent({ numberId: 'n1', url: 'http://x', mode: 'AUDIO' })).rejects.toThrow(/wss/);
  });

  it('searchNumbers, purchaseNumber and setRouting; 403 without PHONE_MANAGE', async () => {
    const mock = mockFetch([
      { json: { available: [{ phoneNumber: '+15555550111' }] } },
      { status: 403, json: { error: { code: 'FORBIDDEN', message: 'Key lacks PHONE_MANAGE' } } },
      { json: { numberId: 'n1' } },
    ]);
    const p = make(mock);
    expect(await p.searchNumbers({ country: 'US', contains: '555' })).toHaveLength(1);
    await expect(p.purchaseNumber('+15555550111')).rejects.toBeInstanceOf(PermissionError);
    await p.setRouting('n1', { routingType: 'AGENT', agentId: 'agt_2' });
    expect(mock.calls[2]!.body).toEqual({ routingType: 'AGENT', agentId: 'agt_2' });
  });

  it('websocket helpers', () => {
    expect(parseServerMessage('{"event":"start","callId":"c1","sampleRateHz":8000,"encoding":"mulaw"}')).toMatchObject({ event: 'start', callId: 'c1' });
    expect(() => parseServerMessage('{"event":"weird"}')).toThrow(/Unknown phone message/);
    expect(parseServerMessage('{"event":"mark","name":"greeting-done"}')).toEqual({ event: 'mark', name: 'greeting-done' });
    expect(encodeClientMessage(reply.text('Hello', true))).toBe('{"event":"text","text":"Hello","final":true}');
    expect(reply.media('AAA=')).toEqual({ event: 'media', payloadB64: 'AAA=' });
    expect([reply.clear(), reply.mark('m'), reply.transfer('+15555550100'), reply.hangup()].map((m) => m.event)).toEqual(['clear', 'mark', 'transfer', 'hangup']);
  });
  it('a refused transfer is a typed error message routed to onTransferNotAllowed; the call goes on', async () => {
    const frame = '{"event":"error","code":"TRANSFER_NOT_ALLOWED","message":"That number is not on the transfer list."}';
    const parsed = parseServerMessage(frame);
    expect(parsed).toEqual({ event: 'error', code: 'TRANSFER_NOT_ALLOWED', message: 'That number is not on the transfer list.' });
    expect(isTransferNotAllowed(parsed)).toBe(true);
    const seen: string[] = [];
    const handle = createMessageHandler({
      onStart: (m) => void seen.push(`start:${m.callId}`),
      onTransferNotAllowed: (m) => void seen.push(`refused:${m.message}`),
      onError: (m) => void seen.push(`error:${m.code}`),
      onPrompt: (m) => void seen.push(`prompt:${m.text}`),
    });
    await handle('{"event":"start","callId":"c1","sampleRateHz":8000,"encoding":"mulaw"}');
    await handle(frame);
    await handle('{"event":"error","code":"SOMETHING_ELSE","message":"x"}');
    await handle('{"event":"prompt","text":"still here","final":true}');
    expect(seen).toEqual(['start:c1', 'refused:That number is not on the transfer list.', 'error:SOMETHING_ELSE', 'prompt:still here']);
    const fallback: string[] = [];
    await createMessageHandler({ onError: (m) => void fallback.push(m.code) })(frame);
    expect(fallback).toEqual(['TRANSFER_NOT_ALLOWED']);
    await expect(createMessageHandler({})(frame)).resolves.toMatchObject({ event: 'error' });
  });
});
