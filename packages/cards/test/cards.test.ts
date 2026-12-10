import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AutessaClient, AutessaError, PermissionError, ValidationError } from '@autessa/core';
import { AutessaCards, CardDetails, isPending, modelSummary, scrubCardNumbers, type AgentCardIntent } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new AutessaCards(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

const CARD = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const REQ = '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b';
const VENDOR = '9f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b';
const intent = (over: Partial<AgentCardIntent> = {}): AgentCardIntent => ({
  id: REQ,
  cardId: CARD,
  type: 'PURCHASE',
  status: 'APPROVED',
  merchantName: 'Staples',
  amountCents: 19_500,
  currency: 'usd',
  createdAt: '2026-12-01T00:00:00Z',
  ...over,
});

describe('AutessaCards', () => {
  it('reads the key from the client and posts to /clients/cards/*', async () => {
    const mock = mockFetch([
      { json: { cards: [{ id: CARD, name: 'Office supplies', status: 'ACTIVE' }] } },
      { json: { cardId: CARD, spendableCents: 50_000, balanceCents: 120_000, sessionToken: 't', errors: [] } },
      { json: { vendors: [{ id: VENDOR, name: 'Acme Cleaning', status: 'ACTIVE', accountLast4: '6789' }] } },
      { json: { vendor: { id: VENDOR, name: 'New Vendor', status: 'PENDING_DETAILS', proposedByAgent: true } } },
    ]);
    const cards = make(mock);
    expect((await cards.listCards())[0]!.name).toBe('Office supplies');
    expect(await cards.balance(CARD)).toEqual({ cardId: CARD, spendableCents: 50_000, balanceCents: 120_000 });
    expect((await cards.vendors())[0]!.accountLast4).toBe('6789');
    expect((await cards.proposeVendor('New Vendor')).status).toBe('PENDING_DETAILS');

    expect(mock.calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      'POST /clients/cards/cards',
      'POST /clients/cards/balance',
      'POST /clients/cards/vendors',
      'POST /clients/cards/vendors/propose',
    ]);
    expect(mock.calls[0]!.body).toEqual({});
    expect(mock.calls[1]!.body).toEqual({ cardId: CARD });
    expect(mock.calls[3]!.body).toEqual({ name: 'New Vendor' });
    expect(mock.calls[0]!.headers['authorization']).toBe(TEST_KEY);
    expect(mock.calls[0]!.headers['user-agent']).toMatch(/\(cards\)$/);
    expect(mock.calls[0]!.url.search).toBe('');
  });

  it('requestPurchase sends a PURCHASE intent and returns the request', async () => {
    const mock = mockFetch([{ json: { request: intent({ status: 'PENDING_APPROVAL' }) } }]);
    const r = await make(mock).requestPurchase({
      cardId: CARD,
      merchant: 'Staples',
      amountCents: 19_500,
      items: [{ name: 'Paper', quantity: 10, unitPriceCents: 1_950 }],
      reason: 'Printer paper for the office',
      merchantUrl: 'https://www.staples.com',
    });
    expect(r.status).toBe('PENDING_APPROVAL');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/cards/intents');
    expect(mock.calls[0]!.body).toEqual({
      cardId: CARD,
      type: 'PURCHASE',
      merchantName: 'Staples',
      amountCents: 19_500,
      merchantUrl: 'https://www.staples.com',
      items: [{ name: 'Paper', quantity: 10, unitPriceCents: 1_950 }],
      reason: 'Printer paper for the office',
    });
    expect(mock.calls[0]!.headers['idempotency-key']).toBeTruthy();
  });

  it('requestSubscription and payBill send their own shapes', async () => {
    const mock = mockFetch([
      { json: { request: intent({ type: 'SUBSCRIPTION', cadence: 'MONTHLY' }) } },
      { json: { request: intent({ type: 'BILL_PAY', vendorId: VENDOR, merchantName: null }) } },
    ]);
    const cards = make(mock);
    await cards.requestSubscription({ cardId: CARD, merchant: 'Figma', amountPerCycleCents: 1_500, cadence: 'MONTHLY', reason: 'Design seat' });
    await cards.payBill({ cardId: CARD, vendorId: VENDOR, amountCents: 42_000, invoiceRef: 'INV-1042', invoiceText: 'Cleaning, November' });
    expect(mock.calls[0]!.body).toEqual({ cardId: CARD, type: 'SUBSCRIPTION', merchantName: 'Figma', amountCents: 1_500, cadence: 'MONTHLY', reason: 'Design seat' });
    expect(mock.calls[1]!.body).toEqual({ cardId: CARD, type: 'BILL_PAY', vendorId: VENDOR, amountCents: 42_000, invoiceRef: 'INV-1042', invoiceText: 'Cleaning, November' });
  });

  it('checks arguments before calling', async () => {
    const cards = make(mockFetch([]));
    await expect(cards.requestPurchase({ cardId: CARD, merchant: '', amountCents: 100 })).rejects.toThrow(/merchant is required/);
    await expect(cards.requestPurchase({ cardId: CARD, merchant: 'X', amountCents: 1.5 })).rejects.toThrow(/whole number of cents/);
    await expect(cards.payBill({ cardId: CARD, vendorId: VENDOR, amountCents: 0 })).rejects.toThrow(/whole number of cents/);
    await expect(cards.getRequest('')).rejects.toBeInstanceOf(AutessaError);
  });

  it('getRequest long-polls with a timeout longer than the wait', async () => {
    const mock = mockFetch([{ json: { request: intent() } }, { json: { request: intent() } }]);
    const cards = make(mock);
    await cards.getRequest(REQ);
    await cards.getRequest(REQ, { waitSeconds: 500 });
    expect(mock.calls[0]!.body).toEqual({ id: REQ });
    expect(mock.calls[1]!.body).toEqual({ id: REQ, waitSeconds: 60 });
  });

  it('waitForDecision loops /intents/get with waitSeconds=60 until decided', async () => {
    const mock = mockFetch([
      { json: { request: intent({ status: 'PENDING_REVIEW' }) } },
      { json: { request: intent({ status: 'PENDING_APPROVAL' }) } },
      { json: { request: intent({ status: 'DECLINED', declineReason: 'Over the per-payment cap' }) } },
    ]);
    const r = await make(mock).waitForDecision(REQ, { sleep: noSleep });
    expect(r.status).toBe('DECLINED');
    expect(mock.calls).toHaveLength(3);
    for (const c of mock.calls) expect(c.body).toEqual({ id: REQ, waitSeconds: 60 });
  });

  it('waitForDecision returns the pending request once the timeout passes', async () => {
    const mock = mockFetch(() => ({ json: { request: intent({ status: 'PENDING_APPROVAL' }) } }));
    const r = await make(mock).waitForDecision(REQ, { timeoutSeconds: 0, sleep: noSleep });
    expect(isPending(r)).toBe(true);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.body).toEqual({ id: REQ });
  });

  it('cardDetails masks the number and cvc everywhere it could be printed', async () => {
    const mock = mockFetch([
      {
        json: {
          number: '4242 4242 4242 4242',
          cvc: '987',
          expMonth: 7,
          expYear: 2029,
          cardholderName: 'Acme Inc',
          billingPostalCode: '98101',
          limitCents: 19_500,
          merchant: 'Staples',
          sessionToken: 'tok',
        },
      },
    ]);
    const d = await make(mock).cardDetails(REQ);
    expect(mock.calls[0]!.url.pathname).toBe('/clients/cards/intents/card');
    expect(mock.calls[0]!.body).toEqual({ id: REQ });
    expect(d).toBeInstanceOf(CardDetails);
    expect(d.number).toBe('4242424242424242');
    expect(d.cvc).toBe('987');
    expect(d.last4).toBe('4242');
    expect(d.expiry).toBe('07/29');
    for (const shown of [String(d), `${d}`, JSON.stringify(d), inspect(d), inspect({ nested: d }), JSON.stringify({ ...d }), Object.keys(d).join(',')]) {
      expect(shown).not.toContain('4242424242424242');
      expect(shown).not.toContain('987');
    }
    expect(String(d)).toBe('Card •••• 4242 exp 07/29, limit $195.00, Staples');
    expect(JSON.parse(JSON.stringify(d))).toMatchObject({ number: '•••• 4242', cvc: '•••', merchant: 'Staples' });
  });

  it('cardDetails a second time surfaces the 410', async () => {
    const mock = mockFetch([{ status: 410, json: { errors: ['These card details were already handed out.'] } }]);
    const err = await make(mock).cardDetails(REQ).catch((e) => e);
    expect(err).toBeInstanceOf(AutessaError);
    expect(err.status).toBe(410);
    expect(err.message).toMatch(/already handed out/);
  });

  it('cancel posts the id; plain-language errors come through', async () => {
    const mock = mockFetch([
      { json: { request: intent({ status: 'CANCELED' }) } },
      { status: 403, json: { errors: ["This card isn't bound to this key."] } },
      { status: 422, json: { errors: ['The card provider refused it.'] } },
    ]);
    const cards = make(mock);
    expect((await cards.cancel(REQ)).status).toBe('CANCELED');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/cards/intents/cancel');
    const denied = await cards.balance(CARD).catch((e) => e);
    expect(denied).toBeInstanceOf(PermissionError);
    expect(denied.message).toBe("This card isn't bound to this key.");
    expect(denied.hint).toMatch(/Agent Cards/);
    await expect(cards.listCards()).rejects.toBeInstanceOf(ValidationError);
  });

  it('fails clearly when the response has no request', async () => {
    await expect(make(mockFetch([{ json: {} }])).cancel(REQ)).rejects.toThrow(/did not return a request/);
  });
});

describe('modelSummary', () => {
  it('describes each kind of request in plain words', () => {
    expect(modelSummary(intent({ cardSummary: 'card ready ••••4242, $195 limit, Staples' }))).toBe(
      `Approved: purchase of $195.00 at Staples. card ready ••••4242, $195 limit, Staples. Request ${REQ}.`,
    );
    expect(modelSummary(intent({ status: 'PENDING_APPROVAL' }))).toBe(
      `Waiting for a person to approve: purchase of $195.00 at Staples. A person was asked to approve it. Request ${REQ}.`,
    );
    expect(modelSummary(intent({ type: 'SUBSCRIPTION', cadence: 'MONTHLY', amountCents: 1_500, merchantName: 'Figma' }))).toBe(
      `Approved: subscription of $15.00/month at Figma. Request ${REQ}.`,
    );
    expect(modelSummary(intent({ type: 'BILL_PAY', merchantName: null, invoiceRef: 'INV-1042', amountCents: 42_000 }))).toBe(
      `Approved: bill payment of $420.00 for invoice INV-1042. The payment was sent. Request ${REQ}.`,
    );
    expect(modelSummary(intent({ status: 'DECLINED', declineReason: 'Over the per-payment cap.' }))).toBe(
      `Declined: purchase of $195.00 at Staples. Reason: Over the per-payment cap. Request ${REQ}.`,
    );
  });

  it('never carries a card number, even if one slips into free text', () => {
    const s = modelSummary(intent({ status: 'DECLINED', declineReason: 'card 4242-4242-4242-4242 refused' }));
    expect(s).not.toMatch(/4242-4242/);
    expect(s).toContain('[card number removed]');
    expect(scrubCardNumbers('invoice 1042, amount 19500')).toBe('invoice 1042, amount 19500');
    expect(scrubCardNumbers('id 12345678-1234-1234-abcd-123456789012')).toBe('id 12345678-1234-1234-abcd-123456789012');
    expect(scrubCardNumbers('card 4242 4242 4242 4242.')).toBe('card [card number removed].');
    expect(make(mockFetch([])).modelSummary(intent())).toBe(modelSummary(intent()));
  });
});
