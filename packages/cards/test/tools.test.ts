import { describe, expect, it } from 'vitest';
import { AutessaClient, PermissionError } from '@autessa/core';
import { AutessaCards, CARD_TOOL_NAMES, cardTools, type AgentCardIntent } from '../src/index';
import { mockFetch, noSleep, TEST_KEY, type MockResponse, type RecordedCall } from '../../core/test/mockFetch';

const CARD = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const REQ = '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b';
const VENDOR = '9f1c2b3a-4d5e-4f60-8a7b-1c2d3e4f5a6b';
const PAN = '4242424242424242';
const intent = (over: Partial<AgentCardIntent> = {}): AgentCardIntent => ({
  id: REQ,
  cardId: CARD,
  type: 'PURCHASE',
  status: 'APPROVED',
  merchantName: 'Staples',
  amountCents: 19_500,
  currency: 'usd',
  cardSummary: 'card ready ••••4242, $195 limit, Staples',
  ...over,
});

function setup(routes: Record<string, MockResponse | ((c: RecordedCall) => MockResponse)>, options = {}) {
  const mock = mockFetch((call) => {
    const r = routes[call.url.pathname];
    if (!r) throw new Error(`Unexpected ${call.url.pathname}`);
    return typeof r === 'function' ? r(call) : r;
  });
  const cards = new AutessaCards(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
  const tools = Object.fromEntries(cardTools(cards, options).map((t) => [t.name, t]));
  return { mock, tools };
}

describe('cardTools', () => {
  it('has the nine tools with JSON Schema inputs', () => {
    const { tools } = setup({});
    expect(Object.keys(tools)).toEqual([...CARD_TOOL_NAMES]);
    expect(tools['request_purchase']!.inputSchema.required).toEqual(['merchant', 'amountCents', 'reason']);
    expect(tools['list_payment_cards']!.readOnly).toBe(true);
    expect(tools['pay_bill']!.readOnly).toBe(false);
    const { tools: some } = setup({}, { only: ['request_purchase', 'check_payment_request'], exclude: ['check_payment_request'] });
    expect(Object.keys(some)).toEqual(['request_purchase']);
  });

  it('request_purchase uses the only card and answers with a summary, never the number', async () => {
    const { mock, tools } = setup({
      '/clients/cards/cards': { json: { cards: [{ id: CARD, name: 'Supplies', status: 'ACTIVE' }] } },
      '/clients/cards/intents': { json: { request: intent() } },
    });
    const out = await tools['request_purchase']!.run({ merchant: 'Staples', amountCents: 19_500, reason: 'Paper' });
    expect(out).toBe(
      `Approved: purchase of $195.00 at Staples. card ready ••••4242, $195 limit, Staples. Request ${REQ}. The card is ready for checkout. You never see the card number: approved card details go straight to the checkout code.`,
    );
    expect(out).not.toContain(PAN);
    expect(mock.calls[1]!.body).toEqual({ cardId: CARD, type: 'PURCHASE', merchantName: 'Staples', amountCents: 19_500, reason: 'Paper' });
  });

  it('asks for a cardId when the key has several cards, and returns bad input as text', async () => {
    const { mock, tools } = setup({
      '/clients/cards/cards': { json: { cards: [{ id: CARD, status: 'ACTIVE' }, { id: 'c2', status: 'ACTIVE' }] } },
      '/clients/cards/intents': { status: 422, json: { errors: ['The card provider refused it.'] } },
    });
    expect(await tools['request_purchase']!.run({ merchant: 'Staples', amountCents: 100, reason: 'r' })).toMatch(/more than one card: pass "cardId"/);
    expect(await tools['request_purchase']!.run({ merchant: 'Staples', amountCents: 19.5, reason: 'r', cardId: CARD })).toMatch(/whole number of cents/);
    expect(await tools['request_purchase']!.run({ merchant: 'Staples', amountCents: 100, reason: 'r', cardId: CARD })).toBe(
      "Couldn't ask to make a purchase: The card provider refused it.",
    );
    expect(mock.calls.filter((c) => c.url.pathname === '/clients/cards/intents')).toHaveLength(1);
  });

  it('a pending request tells the model to check again; check_payment_request waits a bounded time', async () => {
    let gets = 0;
    const { mock, tools } = setup(
      {
        '/clients/cards/intents': { json: { request: intent({ type: 'SUBSCRIPTION', cadence: 'MONTHLY', amountCents: 1_500, merchantName: 'Figma', status: 'PENDING_APPROVAL', cardSummary: null }) } },
        '/clients/cards/intents/get': () => {
          gets++;
          return { json: { request: intent({ status: gets < 2 ? 'PENDING_APPROVAL' : 'DECLINED', declineReason: 'Not in the budget', cardSummary: null }) } };
        },
      },
      { cardId: CARD, checkWaitSeconds: 0 },
    );
    const asked = await tools['request_subscription']!.run({ merchant: 'Figma', amountPerCycleCents: 1_500, cadence: 'monthly', reason: 'Design seat' });
    expect(asked).toMatch(/^Waiting for a person to approve: subscription of \$15\.00\/month at Figma\./);
    expect(asked).toMatch(/Call check_payment_request with this request id/);
    expect((mock.calls[0]!.body as any).cadence).toBe('MONTHLY');

    const first = await tools['check_payment_request']!.run({ requestId: REQ });
    expect(first).toMatch(/It is still waiting: call check_payment_request again with the same request id\./);
    expect(mock.calls[1]!.body).toEqual({ id: REQ });
    const second = await tools['check_payment_request']!.run({ requestId: REQ });
    expect(second).toMatch(/^Declined: purchase of \$195\.00 at Staples\. Reason: Not in the budget\./);
    expect(mock.calls[2]!.body).toEqual({ id: REQ });
    const { mock: m2, tools: t2 } = setup({ '/clients/cards/intents/get': { json: { request: intent() } } });
    await t2['check_payment_request']!.run({ requestId: REQ });
    expect(m2.calls[0]!.body).toEqual({ id: REQ, waitSeconds: 60 });
  });

  it('pay_bill, cancel, balance, cards, vendors and propose_vendor answer in plain text', async () => {
    const { mock, tools } = setup(
      {
        '/clients/cards/intents': { json: { request: intent({ type: 'BILL_PAY', vendorId: VENDOR, merchantName: null, invoiceRef: 'INV-7', amountCents: 42_000, cardSummary: null }) } },
        '/clients/cards/intents/cancel': { json: { request: intent({ status: 'CANCELED', cardSummary: null }) } },
        '/clients/cards/balance': { json: { cardId: CARD, spendableCents: 50_000, balanceCents: 120_000, leftTodayCents: 50_000, perPaymentCapCents: 75_000 } },
        '/clients/cards/cards': {
          json: { cards: [{ id: CARD, name: 'Supplies', status: 'ACTIVE', mode: 'SINGLE_USE', billPayEnabled: true, perPaymentCapCents: 75_000, spentThisMonthCents: 1_000 }] },
        },
        '/clients/cards/vendors': { json: { vendors: [{ id: VENDOR, name: 'Acme Cleaning', status: 'ACTIVE', accountLast4: '6789', firstPaidAt: '2026-10-01T00:00:00Z' }] } },
        '/clients/cards/vendors/propose': { json: { vendor: { id: 'v2', name: 'Bright Windows', status: 'PENDING_DETAILS' } } },
      },
      { cardId: CARD },
    );
    expect(await tools['pay_bill']!.run({ vendorId: VENDOR, amountCents: 42_000, invoiceRef: 'INV-7' })).toBe(
      `Approved: bill payment of $420.00 for invoice INV-7. The payment was sent. Request ${REQ}.`,
    );
    expect(await tools['cancel_payment_request']!.run({ requestId: REQ })).toBe(`Canceled: purchase of $195.00 at Staples. Request ${REQ}.`);
    expect(await tools['card_balance']!.run({})).toBe(
      'Can pay up to $500.00 in one payment right now. Left on the card: $500.00 today. Per-payment cap: $750.00. Company balance: $1,200.00.',
    );
    expect(await tools['list_payment_cards']!.run({})).toBe(
      `Cards you may pay with:\n- Supplies (id ${CARD}): ACTIVE, a single-use card per purchase, bill pay on, up to $750.00 per payment, $10.00 spent this month.`,
    );
    expect(await tools['list_vendors']!.run({})).toBe(`Vendors:\n- Acme Cleaning (id ${VENDOR}): ready to pay, account ••••6789.`);
    expect(await tools['propose_vendor']!.run({ name: 'Bright Windows' })).toMatch(/^Suggested Bright Windows \(id v2\)\. A person must add its bank details/);
    expect(mock.calls.find((c) => c.url.pathname === '/clients/cards/balance')!.body).toEqual({ cardId: CARD });
  });

  it('key and permission problems throw instead of going to the model', async () => {
    const { tools } = setup({ '/clients/cards/cards': { status: 403, json: { errors: ['This key lacks the Agent Cards permission.'] } } });
    await expect(tools['list_payment_cards']!.run({})).rejects.toBeInstanceOf(PermissionError);
  });
});
