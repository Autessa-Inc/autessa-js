import { describe, expect, it } from 'vitest';
import { AutessaClient, AutessaError } from '@autessa/core';
import { Firewall } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

describe('firewall configs', () => {
  it('create adds an external agent and gives its firewallId', async () => {
    const mock = mockFetch([{ json: { config: { firewallId: 'fw_1', name: 'Shop', settings: {}, version: 1, warnings: [{ code: 'NEW_ONE', message: 'm' }] } } }]);
    const { config } = await make(mock).configs.create('Shop', { userInputs: { promptInjection: 'BLOCK' } });
    expect(config).toMatchObject({ firewallId: 'fw_1', version: 1, warnings: [{ code: 'NEW_ONE' }] });
    expect(mock.calls[0]!.url.pathname).toBe('/clients/aaf/configs/create');
    expect(mock.calls[0]!.body).toEqual({ config: { name: 'Shop', userInputs: { promptInjection: 'BLOCK' } } });
  });

  it('save sends only what is given, and null as null', async () => {
    const mock = mockFetch([{ json: { config: { version: 2 } } }, { json: { config: { version: 1 } } }]);
    const fw = make(mock);
    await fw.configs.save({ firewallId: 'fw_1', name: 'New name' }, { userInputs: { promptInjection: null, callerId: undefined }, destinations: null });
    expect(mock.calls[0]!.body).toEqual({ config: { firewallId: 'fw_1', name: 'New name', userInputs: { promptInjection: null }, destinations: null } });
    await fw.configs.save({ autessaAgentId: 'a1' }, { destinations: { websites: { list: [] } } }, { version: 0 });
    expect(mock.calls[1]!.body).toEqual({ config: { autessaAgentId: 'a1', destinations: { websites: { list: [] } } }, version: 0 });
  });

  it('a save that someone else was ahead of throws what the server says', async () => {
    const message = 'Someone else changed userInputs.promptInjection since you opened this config. Read it again, then save.';
    const mock = mockFetch([{ status: 409, json: { errors: [message] } }]);
    const err = await make(mock).configs.save({ firewallId: 'fw_1' }, { userInputs: { promptInjection: 'BLOCK' } }, { version: 3 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AutessaError);
    expect(err).toMatchObject({ status: 409, message });
  });

  it('what would fail the second time is sent once', async () => {
    const busy = { status: 503, json: { errors: ['busy'] } };
    const mock = mockFetch([busy, busy, busy, busy, { json: { config: {} } }]);
    const { configs } = make(mock);
    await expect(configs.create('Shop')).rejects.toMatchObject({ status: 503 });
    await expect(configs.save({ firewallId: 'fw_1' }, {}, { version: 0 })).rejects.toMatchObject({ status: 503 });
    await expect(configs.delete({ firewallId: 'fw_1' })).rejects.toMatchObject({ status: 503 });
    await configs.save({ firewallId: 'fw_1' }, {});
    expect(mock.calls).toHaveLength(5);
  });

  it('get reads an agent that never had a config', async () => {
    const config = { autessaAgentId: 'a1', settings: {}, effective: { status: 'OFF' }, version: 0, companyVerificationMethods: ['BY_LETTER'], later: 1 };
    const mock = mockFetch([{ json: { config } }]);
    expect((await make(mock).configs.get({ autessaAgentId: 'a1' })).config).toEqual(config);
    expect(mock.calls[0]!.body).toEqual({ autessaAgentId: 'a1' });
  });

  it('list and delete', async () => {
    const deleted = { deleted: true, phoneNumbers: ['+12065550100'], warning: 'Calls to +12065550100 still come through.' };
    const mock = mockFetch([{ json: { configs: [{ firewallId: 'fw_1' }, { autessaAgentId: 'a1' }] } }, { json: deleted }]);
    const fw = make(mock);
    expect((await fw.configs.list()).configs).toHaveLength(2);
    expect(await fw.configs.delete({ name: 'Shop' })).toEqual(deleted);
    expect(mock.calls.map((c) => [c.url.pathname, c.body])).toEqual([['/clients/aaf/configs/list', {}], ['/clients/aaf/configs/delete', { name: 'Shop' }]]);
  });
});
