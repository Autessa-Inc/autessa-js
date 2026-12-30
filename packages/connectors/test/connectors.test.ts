import { describe, expect, it } from 'vitest';
import { AutessaClient, AutessaError } from '@autessa/core';
import { Connectors } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (...args: Parameters<typeof mockFetch>) => {
  const mock = mockFetch(...args);
  return { mock, connectors: new Connectors(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep })) };
};
const CONNECTION = { connectorId: 'cn_1', connectorName: 'NinjaOne' };
const SETUP = { providerId: 'p_1', name: 'NinjaOne', method: 'CLIENT_CREDENTIALS' };

describe('Connectors', () => {
  it('creates a setup, shares it, connects and calls the service', async () => {
    const { mock, connectors } = make([
      { json: { provider: SETUP } },
      { json: { applied: true } },
      { json: { connector: CONNECTION } },
      { json: { status: 200, headers: { 'content-type': 'application/json' }, body: '[{"id":1}]' } },
    ]);
    const setup = await connectors.setups.create({ name: 'NinjaOne', method: 'CLIENT_CREDENTIALS', secret: 's' });
    await connectors.setups.share(setup.providerId, [{ principal: { type: 'TEAM', id: 't_1' }, level: 'READ' }]);
    const { connection, authorizationUrl } = await connectors.connect(setup.providerId, { name: 'Main' });
    const res = await connectors.request(connection!.connectorId, { path: '/v2/devices', query: { pageSize: 5 } });

    expect(authorizationUrl).toBeNull();
    expect(res.ok).toBe(true);
    expect(res.json()).toEqual([{ id: 1 }]);
    expect(mock.calls.map((c) => c.url.pathname.replace('/autessa_poweruser/connectors/custom-api/', ''))).toEqual([
      'setup-create', 'set-access', 'connect', 'request',
    ]);
    expect(mock.calls.map((c) => c.body)).toEqual([
      { name: 'NinjaOne', method: 'CLIENT_CREDENTIALS', secret: 's' },
      { providerId: 'p_1', changes: [{ principal: { type: 'TEAM', id: 't_1' }, level: 'READ' }], mode: 'MERGE' },
      { providerId: 'p_1', connectorName: 'Main' },
      { connectorId: 'cn_1', path: '/v2/devices', query: { pageSize: 5 } },
    ]);
  });

  it("gives back the service's own error instead of throwing", async () => {
    const { connectors } = make([{ json: { status: 404, headers: {}, body: 'nope' } }]);
    const res = await connectors.request('cn_1', { path: '/x' });
    expect([res.ok, res.status, res.body]).toEqual([false, 404, 'nope']);
  });

  it('never sends a request to the service twice', async () => {
    const { mock, connectors } = make([{ status: 502, json: { errors: ['The service did not answer.'] } }]);
    await expect(connectors.request('cn_1', { method: 'POST', path: '/orders', body: { a: 1 } })).rejects.toBeInstanceOf(AutessaError);
    expect(mock.calls).toHaveLength(1);
  });

  it('sends files and forms, and gives a file back', async () => {
    const { mock, connectors } = make([
      { json: { status: 200, headers: {}, body: 'AAH/', bodyEncoding: 'base64' } },
      { json: { status: 200, headers: {}, body: 'ok' } },
    ]);
    const res = await connectors.request('cn_1', { method: 'POST', path: '/files', file: new Uint8Array([0, 1, 255]), binary: true });
    expect([...res.bytes()]).toEqual([0, 1, 255]);
    await connectors.request('cn_1', {
      method: 'POST', path: '/upload', form: [{ name: 'note', value: 'hi' }, { name: 'doc', fileName: 'a.txt', content: new TextEncoder().encode('hello') }],
    });
    expect(mock.calls.map((c) => c.body)).toEqual([
      { connectorId: 'cn_1', method: 'POST', path: '/files', bodyBase64: 'AAH/', responseEncoding: 'base64' },
      { connectorId: 'cn_1', method: 'POST', path: '/upload', form: [{ name: 'note', value: 'hi' }, { name: 'doc', fileName: 'a.txt', contentBase64: 'aGVsbG8=' }] },
    ]);
  });

  it("connects with the person's own key", async () => {
    const { mock, connectors } = make([{ json: { connector: CONNECTION } }, { json: { connector: CONNECTION } }]);
    await connectors.connect('p_1', { clientId: 'me', secret: 'mine' });
    await connectors.reconnect('cn_1', { secret: 'new' });
    expect(mock.calls.map((c) => c.body)).toEqual([
      { providerId: 'p_1', clientId: 'me', secret: 'mine' }, { connectorId: 'cn_1', secret: 'new' },
    ]);
  });

  it('lists, reads and deletes with the connector type', async () => {
    const { mock, connectors } = make([{ json: { connectors: [CONNECTION] } }, { json: { connector: CONNECTION } }, { json: { message: 'ok' } }]);
    expect(await connectors.list()).toEqual([CONNECTION]);
    expect(await connectors.get(' cn_1 ')).toEqual(CONNECTION);
    await connectors.delete('cn_1');
    expect(mock.calls.map((c) => [c.url.pathname, c.body])).toEqual([
      ['/autessa_poweruser/connectors/all', { connectorType: 'CUSTOM_API' }],
      ['/autessa_poweruser/connectors/get', { connectorType: 'CUSTOM_API', connectorId: 'cn_1' }],
      ['/autessa_poweruser/connectors/delete', { connectorType: 'CUSTOM_API', connectorId: 'cn_1' }],
    ]);
  });

  it('gives a sign-in address for a setup people sign in to, and needs ids', async () => {
    const { mock, connectors } = make([{ json: { authorizationUrl: 'https://login.example.com' } }]);
    expect(await connectors.connect('p_1')).toEqual({ authorizationUrl: 'https://login.example.com', connection: null });
    await expect(connectors.request(' ')).rejects.toThrow('connectorId is required');
    expect(mock.calls).toHaveLength(1);
  });
});
