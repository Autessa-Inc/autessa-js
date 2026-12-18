import { describe, expect, it } from 'vitest';
import { AutessaClient, NotFoundError, PermissionError, ValidationError } from '@autessa/core';
import { Bank, Payments } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const client = (mock: ReturnType<typeof mockFetch>) => new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep });

const ACCOUNT = { accountId: 'ba_1', mask: '0000', name: 'Checking', officialName: null, type: 'depository', subtype: 'checking' };
const CONNECTION = {
  connectorId: 'cn_1', name: 'Operating', institutionName: 'First Platypus Bank', status: 'HEALTHY', lastErrorCode: null,
  linkedAt: null, lastSyncAt: null, accounts: [ACCOUNT], ownerId: 'u_1', sharingLevel: 'COMPANY',
};
const TRANSFER = {
  transferId: 'pt_1', provider: 'NACHA', direction: 'DEBIT', network: 'ach', amountCents: 12_500, currency: 'USD', connectorId: 'cn_1',
  accountId: 'ba_1', description: null, status: 'PENDING_FILE', failureCode: null, failureReason: null, expectedOn: null,
  createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z',
};

describe('Bank (connectors.bank.*)', () => {
  it('asks for a live balance only when told to', async () => {
    const mock = mockFetch([{ json: { data: [] } }, { json: { data: [] } }]);
    const bank = new Bank(client(mock));
    await bank.balances('cn_1');
    await bank.balances('cn_1', { live: true });
    expect(mock.calls.map((c) => c.body)).toEqual([{ connectorId: 'cn_1' }, { connectorId: 'cn_1', live: true }]);
  });

  it('posts each read to its /autessa_poweruser/connectors/bank route and unwraps {data}', async () => {
    const mock = mockFetch([
      { json: { data: [CONNECTION] } },
      { json: { data: [ACCOUNT] } },
      { json: { data: [{ accountId: 'ba_1', mask: '0000', currentCents: 100, availableCents: 90, currency: 'USD' }] } },
      { json: { data: { added: [], modified: [], removed: [], nextCursor: 'c2', hasMore: false } } },
      { json: { data: { accountId: 'ba_1', scores: { legalName: 92 } } } },
    ]);
    const bank = new Bank(client(mock));
    expect(await bank.list()).toEqual([CONNECTION]);
    expect(await bank.accounts('cn_1', { refresh: true })).toEqual([ACCOUNT]);
    expect((await bank.balances(101, { accountIds: ['ba_1'] }))[0]!.availableCents).toBe(90);
    expect((await bank.transactionsSync('cn_1', { cursor: 'c1', count: 50 })).nextCursor).toBe('c2');
    expect((await bank.identityMatch('cn_1', { accountId: 'ba_1', legalName: 'Acme LLC' })).scores).toEqual({ legalName: 92 });

    expect(mock.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /autessa_poweruser/connectors/bank/list',
      'POST /autessa_poweruser/connectors/bank/accounts',
      'POST /autessa_poweruser/connectors/bank/balances',
      'POST /autessa_poweruser/connectors/bank/transactions/sync',
      'POST /autessa_poweruser/connectors/bank/identity/match',
    ]);
    expect(mock.calls.map((c) => c.body)).toEqual([
      {},
      { connectorId: 'cn_1', refresh: true },
      { connectorId: 101, accountIds: ['ba_1'] },
      { connectorId: 'cn_1', cursor: 'c1', count: 50 },
      { accountId: 'ba_1', legalName: 'Acme LLC', connectorId: 'cn_1' },
    ]);
    expect(mock.calls[0]!.headers['authorization']).toBe(TEST_KEY);
    expect(mock.calls[0]!.headers['user-agent']).toMatch(/\(bank\)$/);
  });

  it('sends only what was given', async () => {
    const mock = mockFetch([{ json: { data: [] } }, { json: { data: { added: [], modified: [], removed: [], nextCursor: 'c', hasMore: false } } }]);
    const bank = new Bank(client(mock));
    await bank.accounts('cn_1');
    await bank.transactionsSync('cn_1');
    expect(mock.calls.map((c) => c.body)).toEqual([{ connectorId: 'cn_1' }, { connectorId: 'cn_1' }]);
  });

  it('has no way to link a bank, exchange a token or read numbers', () => {
    const names = Object.getOwnPropertyNames(Bank.prototype);
    expect(names.sort()).toEqual(['accounts', 'balances', 'call', 'constructor', 'identityMatch', 'list', 'transactionsSync']);
    for (const n of ['linkToken', 'exchange', 'authNumbers', 'remove', 'grants']) expect(names).not.toContain(n);
  });

  it("a refusal is a typed error with the platform's code", async () => {
    const mock = mockFetch([
      { status: 404, json: { errors: ['Bank connection not found.'], code: 'CONNECTOR_NOT_FOUND', errorCode: 'CONNECTOR_NOT_FOUND', retryable: false } },
      { status: 400, json: { errors: ['accountIds must be a list.'], code: 'BAD_INPUT', errorCode: 'BAD_INPUT', retryable: false } },
      { status: 403, json: { errors: ["Bank accounts aren't available on this deployment."], code: 'NOT_ENABLED', errorCode: 'NOT_ENABLED', retryable: false } },
    ]);
    const bank = new Bank(client(mock));
    // Not shared with this caller: the same answer as a connection that doesn't exist.
    const hidden = await bank.balances('cn_1').catch((e) => e);
    expect(hidden).toBeInstanceOf(NotFoundError);
    expect(hidden).toMatchObject({ status: 404, code: 'CONNECTOR_NOT_FOUND' });
    expect(await bank.balances('cn_1').catch((e) => e)).toBeInstanceOf(ValidationError);
    expect(await bank.accounts('cn_1').catch((e) => e)).toBeInstanceOf(PermissionError);
  });

  it('needs a connector id', async () => {
    await expect(new Bank(client(mockFetch([]))).accounts('  ')).rejects.toThrow(/connectorId is required/);
  });
});

describe('Payments (payments.transfers.*)', () => {
  it("lists, gets and reads events of the transfers on the caller's connections", async () => {
    const mock = mockFetch([
      { json: { data: [TRANSFER] } },
      { json: { data: TRANSFER } },
      { json: { data: { events: [{ eventId: 3, transferId: 'pt_1', type: 'CREATED', status: 'PENDING_FILE', code: null, at: '2026-12-03T00:00:00Z' }], nextAfterId: 3 } } },
    ]);
    const payments = new Payments(client(mock));
    expect(await payments.transfers.list({ limit: 20 })).toEqual([TRANSFER]);
    expect((await payments.transfers.get('pt_1')).status).toBe('PENDING_FILE');
    expect((await payments.transfers.events({ afterId: 2 })).nextAfterId).toBe(3);
    expect(mock.calls.map((c) => `${c.url.pathname} ${JSON.stringify(c.body)}`)).toEqual([
      '/autessa_poweruser/payments/transfers/list {"limit":20}',
      '/autessa_poweruser/payments/transfers/get {"transferId":"pt_1"}',
      '/autessa_poweruser/payments/transfers/events {"afterId":2}',
    ]);
    expect(mock.calls[0]!.headers['user-agent']).toMatch(/\(payments\)$/);
  });

  it('cannot move money: no create, debit or credit', () => {
    expect(Object.keys(new Payments(client(mockFetch([]))).transfers).sort()).toEqual(['events', 'get', 'list']);
  });

  it('a transfer on a connection the caller may not use is not found', async () => {
    const mock = mockFetch([{ status: 404, json: { errors: ['Transfer not found.'], code: 'NOT_FOUND', errorCode: 'NOT_FOUND', retryable: false } }]);
    expect(await new Payments(client(mock)).transfers.get('pt_x').catch((e) => e)).toBeInstanceOf(NotFoundError);
  });
});
