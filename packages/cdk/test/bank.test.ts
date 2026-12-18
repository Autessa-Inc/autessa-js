import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, runTests, type Harness } from '../src/internal';
import type { FakeBankFixture } from '../src';

// One tool per helper call: `call` names the helper method, `args` its arguments (JSON text), so a test
// drives every bank.* / payments.* method through a real script.
const CALL = `
var a = JSON.parse(variables.get('args') || '[]');
var m = variables.get('call').split('.');
var h = m[0] === 'bank' ? bank : m[0] === 'connector' ? connector : payments;
response.setResponse(JSON.parse(h[m[1]].apply(h, a)));
`;

const PROJECT = `metadata: { name: bank-fake }
resources:
  agents:
    - { logicalId: Bookkeeper, name: Bookkeeper, agent: { instructions: Keep the books. }, toolRefs: [Bank] }
  tools:
    - { logicalId: Bank, source: tools/call.as, tool: { name: Bank } }
`;

// cn_ops: the default person's own, shared with a finance person, the Accounting team and the Books app.
// 202: someone else's, shared with the whole company, needing a reconnect. 303: someone else's, private.
const FIXTURE: FakeBankFixture = {
  connections: [
    {
      connectorId: 'cn_ops',
      name: 'Operating',
      institutionName: 'First Platypus Bank',
      sharedWith: { users: ['user-finance'], teams: ['Accounting'], apps: ['Books'] },
      accounts: [
        { accountId: 'ba_chk', mask: '1111222233330000', name: 'Checking', type: 'depository', subtype: 'checking', currentCents: 125_000, availableCents: 120_000, routingNumber: '011401533', accountNumber: '1111222233330000', owner: { legalName: 'Acme LLC', email: 'books@acme.test' } },
        { accountId: 'ba_sav', mask: '4444', name: 'Savings', type: 'depository', subtype: 'savings', currentCents: 900_000, availableCents: 900_000 },
      ],
      transactions: [
        { transactionId: 't1', accountId: 'ba_chk', amountCents: 1_250, date: '2026-01-02', name: 'Coffee', originalDescription: 'SQ *COFFEE 0102', accountOwner: 'Pat', counterparty: 'Coffee Co' },
        { transactionId: 't2', accountId: 'ba_chk', amountCents: -50_000, date: '2026-01-03', name: 'Deposit' },
        { transactionId: 't3', accountId: 'ba_sav', amountCents: 300, date: '2026-01-04', name: 'Fee', pending: true },
      ],
    },
    { connectorId: 202, name: 'Expired', owner: 'pat@example.test', status: 'NEEDS_RECONNECT', sharedWith: { company: true }, accounts: [{ accountId: 'ba_old', mask: '9999' }] },
    { connectorId: 303, name: 'Private', owner: 'pat@example.test', accounts: [{ accountId: 'ba_p', mask: '5555' }] },
  ],
  app: 'Books',
};

const FINANCE = { user: { id: 'user-finance' } };
const STRANGER = { user: { id: 'user-sales' } };
const TEAM = { user: { id: 'user-team' }, teams: ['Accounting'] };
const VISITOR = { appUserEmail: 'v@example.test' };

let dir: string;
let h: Harness;

function call(method: string, ...args: unknown[]): any {
  return callAs(undefined, method, ...args);
}
function callAs(as: unknown, method: string, ...args: unknown[]): any {
  const r = h.run('Bank', { call: method, args: JSON.stringify(args) }, as === undefined ? {} : { as: as as any });
  expect(r.error).toBeNull();
  return r.json;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'autessa-bank-'));
  mkdirSync(join(dir, 'tools'));
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'autessa.yaml'), PROJECT);
  writeFileSync(join(dir, 'tools', 'call.as'), CALL);
  h = await createHarness({ projectDir: dir });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  h.reset();
  h.bank(FIXTURE);
});

describe('the fake bank: bank.*', () => {
  it('reads accounts with the last 4 digits only', () => {
    const r = call('bank.accounts', 'cn_ops');
    expect(r.success).toBe(true);
    expect(r.data).toEqual([
      { accountId: 'ba_chk', mask: '0000', name: 'Checking', officialName: null, type: 'depository', subtype: 'checking' },
      { accountId: 'ba_sav', mask: '4444', name: 'Savings', officialName: null, type: 'depository', subtype: 'savings' },
    ]);
    expect(JSON.stringify(r)).not.toContain('1111222233330000');
    expect(call('bank.balances', 'cn_ops', JSON.stringify({ accountIds: ['ba_sav'] })).data).toEqual([
      { accountId: 'ba_sav', mask: '4444', currentCents: 900_000, availableCents: 900_000, currency: 'USD' },
    ]);
  });

  it("pages transactions with the caller's cursor", () => {
    const first = call('bank.transactionsSync', 'cn_ops', JSON.stringify({ count: 2 })).data;
    expect(first.added.map((t: any) => t.transactionId)).toEqual(['t1', 't2']);
    expect(first.hasMore).toBe(true);
    expect(first.added[0]).toMatchObject({ originalDescription: 'SQ *COFFEE 0102', accountOwner: 'Pat', counterparty: 'Coffee Co' });
    expect(first.added[1]).toMatchObject({ originalDescription: null, accountOwner: null, counterparty: null });
    const next = call('bank.transactionsSync', 'cn_ops', JSON.stringify({ cursor: first.nextCursor, count: 2 })).data;
    expect(next.added.map((t: any) => t.transactionId)).toEqual(['t3']);
    expect(next).toMatchObject({ hasMore: false, modified: [], removed: [] });
    expect(call('bank.transactionsSync', 'cn_ops', JSON.stringify({ cursor: 'junk' }))).toMatchObject({ success: false, code: 'CURSOR_RESET' });
  });

  it('answers identity match scores only', () => {
    const r = call('bank.identityMatch', 'cn_ops', JSON.stringify({ accountId: 'ba_chk', legalName: 'acme llc', email: 'x@y.test' }));
    expect(r.data).toEqual({ accountId: 'ba_chk', scores: { legalName: 100, emailAddress: 0 } });
  });

  it('uses the normal connector rule: owner, shared person or team, company', () => {
    // The owner, a person and a team it is shared with.
    for (const as of [undefined, FINANCE, TEAM]) expect(callAs(as, 'bank.accounts', 'cn_ops').success, JSON.stringify(as)).toBe(true);
    // Not shared with them: the same answer as a connection that doesn't exist, and no scope named.
    const hidden = callAs(STRANGER, 'bank.accounts', 'cn_ops');
    expect(hidden).toEqual({ success: false, code: 'CONNECTOR_NOT_FOUND', error: expect.any(String), retryable: false });
    expect(call('bank.accounts', '999')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
    expect(call('bank.accounts', '303')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
    expect(callAs({ user: { email: 'pat@example.test' } }, 'bank.accounts', '303').success).toBe(true);
    // Shared with the company: everyone, a stranger and a system run too.
    for (const as of [undefined, STRANGER, { system: true }, VISITOR]) expect(callAs(as, 'bank.accounts', '202').success, JSON.stringify(as)).toBe(true);
    expect(call('bank.balances', '202')).toMatchObject({ success: false, code: 'NEEDS_RECONNECT' });
  });

  it("an app's visitor uses what is shared with the app or the company, not a person's shares", () => {
    expect(callAs(VISITOR, 'bank.accounts', 'cn_ops').success).toBe(true);
    expect(callAs({ anonymous: true }, 'bank.accounts', 'cn_ops').success).toBe(true);
    expect(callAs({ system: true }, 'bank.accounts', 'cn_ops')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
    h.bank({ ...FIXTURE, app: 'OtherApp' });
    expect(callAs(VISITOR, 'bank.accounts', 'cn_ops')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
  });

  it("no agent, tool-only or recorded-output rules: authNumbers and transfers work for anyone who may use the connection", () => {
    const viaAgent = h.run('Bank', { call: 'bank.authNumbers', args: JSON.stringify(['cn_ops', 'ba_chk']) }, { environment: { AUTESSA_AGENT_NAME: 'Bookkeeper' } });
    expect(viaAgent.json.data).toEqual({ accountId: 'ba_chk', mask: '0000', routingNumber: '011401533', accountNumber: '1111222233330000', wireRoutingNumber: null });
    expect(callAs(FINANCE, 'bank.authNumbers', 'cn_ops', 'ba_chk').success).toBe(true);
    expect(callAs(STRANGER, 'bank.authNumbers', 'cn_ops', 'ba_chk')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
  });

  it('connector.listConnectors() lists the bank connections the run may use', () => {
    const ids = (as: unknown) => callAs(as, 'connector.listConnectors').connectors.map((c: any) => c.connectorId);
    expect(ids(undefined)).toEqual(['cn_ops', '202']);
    expect(ids(STRANGER)).toEqual(['202']);
    expect(callAs(STRANGER, 'connector.listConnectors').connectors[0]).toEqual({ connectorId: '202', connectorSqid: '202', legacyConnectorId: 202, connectorName: 'Expired', connectorType: 'PLAID_BANK', isActive: true });
    // A stub still wins.
    h.stub('helper', JSON.stringify({ success: true, connectors: [] }), { path: 'connector.listConnectors' } as any);
    expect(call('connector.listConnectors').connectors).toEqual([]);
  });

  it('a method the helper does not have is a TypeError, as on the platform', () => {
    const r = h.run('Bank', { call: 'bank.linkToken', args: '[]' });
    expect(r.errorCategory).toBe('JS_TYPE_ERROR');
  });

  it('NOT_ENABLED when the switch is off; no fixture means no connections', () => {
    h.bank({ ...FIXTURE, enabled: false });
    expect(call('bank.accounts', 'cn_ops')).toMatchObject({ success: false, code: 'NOT_ENABLED' });
    h.bank(null);
    expect(call('bank.accounts', 'cn_ops')).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
  });

  it('refuses a fixture the platform could not hold', () => {
    expect(() => h.bank({ grants: [] } as any)).toThrow(/no grants/);
    expect(() => h.bank({ connections: [{ connectorId: 1, nope: true } as any] })).toThrow(/unknown key "nope"/);
    expect(() => h.bank({ connections: [{ connectorId: 1, sharedWith: { everyone: true } as any }] })).toThrow(/unknown key "everyone"/);
    expect(() => h.bank({ connections: [{ connectorId: 1, sharedWith: { users: 'pat' as any } }] })).toThrow(/list of names/);
  });
});

describe('the fake bank: payments.*', () => {
  const debit = (over: object = {}) => JSON.stringify({ connectorId: 'cn_ops', accountId: 'ba_chk', amountCents: 12_500, idempotencyKey: 'inv-1', ...over });

  it('debits once per idempotency key; NACHA transfers wait for the file', () => {
    const first = call('payments.debit', debit());
    expect(first.data).toMatchObject({ transferId: 'pt_local_1', provider: 'NACHA', direction: 'DEBIT', status: 'PENDING_FILE', amountCents: 12_500, accountId: 'ba_chk', connectorId: 'cn_ops' });
    expect(call('payments.debit', debit()).data.transferId).toBe('pt_local_1');
    // The same key from someone else who may use the connection is the same transfer.
    expect(callAs(FINANCE, 'payments.debit', debit()).data.transferId).toBe('pt_local_1');
    expect(call('payments.debit', debit({ amountCents: 1 }))).toMatchObject({ success: false, code: 'BAD_INPUT' });
    expect(call('payments.status', 'pt_local_1').data.status).toBe('PENDING_FILE');
    const events = call('payments.events', JSON.stringify({ afterId: 0 })).data;
    expect(events.events.map((e: any) => e.type)).toEqual(['AUTHORIZATION', 'CREATED']);
    expect(events.nextAfterId).toBe(2);
  });

  it('authorize decides without moving money; a debit over the available balance is declined', () => {
    expect(call('payments.authorize', JSON.stringify({ connectorId: 'cn_ops', accountId: 'ba_chk', amountCents: 500, idempotencyKey: 'a-1', direction: 'credit' })).data.status).toBe('AUTHORIZED');
    expect(call('payments.debit', debit({ amountCents: 120_001, idempotencyKey: 'big' })).data).toMatchObject({ status: 'DECLINED', failureCode: 'NSF' });
  });

  it('works from an agent\'s turn; a connection the caller may not use is not found, and so are its transfers', () => {
    const r = h.run('Bank', { call: 'payments.debit', args: JSON.stringify([debit()]) }, { environment: { AUTESSA_AGENT_NAME: 'Bookkeeper' } });
    expect(r.json).toMatchObject({ success: true, data: { status: 'PENDING_FILE' } });
    expect(callAs(STRANGER, 'payments.debit', debit({ idempotencyKey: 'x' }))).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
    expect(callAs(STRANGER, 'payments.status', 'pt_local_1')).toMatchObject({ success: false, code: 'NOT_FOUND' });
    expect(callAs(STRANGER, 'payments.events', '{}').data.events).toEqual([]);
    expect(callAs(FINANCE, 'payments.status', 'pt_local_1').data.transferId).toBe('pt_local_1');
  });

  it('nachaFile moves the pending transfers into the file', () => {
    call('payments.debit', debit());
    call('payments.credit', debit({ idempotencyKey: 'pay-2', amountCents: 2_000 }));
    const file = call('payments.nachaFile', JSON.stringify({ connectorId: 'cn_ops', effectiveDate: '2026-01-20', originator: { companyName: 'Acme' } })).data;
    expect(file).toMatchObject({ entryCount: 2, totalDebitCents: 12_500, totalCreditCents: 2_000, transferIds: ['pt_local_1', 'pt_local_2'] });
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(call('payments.status', 'pt_local_1').data.status).toBe('IN_FILE');
    expect(callAs(STRANGER, 'payments.nachaFile', JSON.stringify({ connectorId: 'cn_ops' }))).toMatchObject({ success: false, code: 'CONNECTOR_NOT_FOUND' });
  });

  it('TRANSFER_NOT_ENABLED before payments are set up', () => {
    h.bank({ ...FIXTURE, paymentsProvider: 'NONE' });
    expect(call('payments.debit', debit())).toMatchObject({ success: false, code: 'TRANSFER_NOT_ENABLED' });
  });
});

describe("the fake bank: an app's REST calls", () => {
  const app = (route: string, body: object, as?: unknown) => h.backend.httpSdk(`poweruser.${route}`, body, as as any);

  it('list answers the connections the caller may use, in the platform\'s shape', () => {
    expect(app('connectors.bank.list', {}).data.data).toEqual([
      {
        connectorId: 'cn_ops', name: 'Operating', institutionName: 'First Platypus Bank', status: 'HEALTHY', lastErrorCode: null, linkedAt: null, lastSyncAt: null,
        accounts: [{ accountId: 'ba_chk', mask: '0000', name: 'Checking', officialName: null, type: 'depository', subtype: 'checking' }, { accountId: 'ba_sav', mask: '4444', name: 'Savings', officialName: null, type: 'depository', subtype: 'savings' }],
        ownerId: 'owner', sharingLevel: 'SPECIFIC_MEMBER',
      },
      { connectorId: '202', name: 'Expired', institutionName: null, status: 'NEEDS_REAUTH', lastErrorCode: null, linkedAt: null, lastSyncAt: null, accounts: [{ accountId: 'ba_old', mask: '9999', name: null, officialName: null, type: null, subtype: null }], ownerId: 'pat@example.test', sharingLevel: 'COMPANY' },
    ]);
    expect(app('connectors.bank.list', {}, STRANGER).data.data.map((c: any) => c.connectorId)).toEqual(['202']);
    expect(app('connectors.bank.list', {}, VISITOR).data.data.map((c: any) => c.connectorId)).toEqual(['cn_ops', '202']);
    expect(app('connectors.bank.grants', {})).toMatchObject({ ok: false });
  });

  it('reads as the call\'s identity, with the sqid or the number, and answers {data}', () => {
    expect(app('connectors.bank.accounts', { connectorId: 'cn_ops' })).toMatchObject({ ok: true, data: { data: [{ accountId: 'ba_chk', mask: '0000' }, { accountId: 'ba_sav' }] } });
    expect(app('connectors.bank.accounts', { connectorId: 202 }, STRANGER).ok).toBe(true);
    expect(app('connectors.bank.transactions.sync', { connectorId: 'cn_ops', count: 1 }, FINANCE).data.data.added).toHaveLength(1);
  });

  it("refuses with the platform's status and error body, and no missingScope", () => {
    const r = app('connectors.bank.balances', { connectorId: 'cn_ops' }, STRANGER);
    expect(r).toMatchObject({ ok: false, status: 404, body: { code: 'CONNECTOR_NOT_FOUND', errorCode: 'CONNECTOR_NOT_FOUND', retryable: false } });
    expect(r.body.missingScope).toBeUndefined();
    expect(app('connectors.bank.accounts', {})).toMatchObject({ ok: false, status: 400, body: { code: 'BAD_INPUT' } });
  });

  it('sees the transfers on the connections it may use, whoever made them', () => {
    call('payments.debit', JSON.stringify({ connectorId: 'cn_ops', accountId: 'ba_chk', amountCents: 100, idempotencyKey: 'k' }));
    expect(app('payments.transfers.list', {}).data.data.map((t: any) => t.transferId)).toEqual(['pt_local_1']);
    expect(app('payments.transfers.get', { transferId: 'pt_local_1' }, VISITOR).data.data.status).toBe('PENDING_FILE');
    expect(app('payments.transfers.list', {}, STRANGER).data.data).toEqual([]);
    expect(app('payments.transfers.get', { transferId: 'pt_local_1' }, STRANGER)).toMatchObject({ ok: false, status: 404, body: { code: 'NOT_FOUND' } });
    expect(app('payments.transfers.events', {}, STRANGER).data.data).toEqual({ events: [], nextAfterId: 2 });
  });
});

describe('the fake bank in test files', () => {
  it("a file's `bank` applies to every case, and a case's own replaces it", async () => {
    writeFileSync(join(dir, 'tests', 'bank.test.yaml'), `name: Bank
bank:
  connections: [{ connectorId: 101, accounts: [{ accountId: ba_1, mask: "1234" }] }]
cases:
  - name: reads the file's bank
    run: Bank
    inputs: { call: bank.accounts, args: '["101"]' }
    expect: { response: { success: true, data: [{ accountId: ba_1, mask: "1234" }] } }
  - name: a case's bank replaces it
    bank: { connections: [{ connectorId: 101, owner: pat@example.test }] }
    run: Bank
    inputs: { call: bank.accounts, args: '["101"]' }
    expect: { response: { success: false, code: CONNECTOR_NOT_FOUND } }
`);
    const run = await runTests({ projectDir: dir });
    rmSync(join(dir, 'tests', 'bank.test.yaml'));
    expect(run.report).toContain('2 passed, 0 failed');
  });
});
