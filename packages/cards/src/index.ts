import {
  type AgentCard,
  type AgentCardBalance,
  type AgentCardCadence,
  type AgentCardCreateIntentRequest,
  type AgentCardDetails,
  type AgentCardIntent,
  type AgentCardIntentResponse,
  type AgentCardIntentStatus,
  type AgentCardItem,
  type AgentCardsResponse,
  type AgentCardVendor,
  type AgentCardVendorResponse,
  type AgentCardVendorsResponse,
  AutessaError,
  type AutessaClient,
  type ClientLike,
  resolveClient,
  sleep as defaultSleep,
} from '@autessa/core';

export type {
  AgentCard,
  AgentCardAiVerdict,
  AgentCardBalance,
  AgentCardCadence,
  AgentCardIntent,
  AgentCardIntentStatus,
  AgentCardIntentType,
  AgentCardItem,
  AgentCardReason,
  AgentCardVendor,
} from '@autessa/core';

/** A one-time buy: Autessa issues a single-use card locked to the merchant and amount once it is approved. */
export interface PurchaseRequest {
  /** One of this key's cards (`listCards()`). */
  cardId: string;
  /** The store, as it will appear on the charge. */
  merchant: string;
  /** The total, in cents. */
  amountCents: number;
  /** What is being bought. Shown to approvers and to the AI review. */
  items?: AgentCardItem[];
  /** Why the agent is paying. Shown to approvers and to the AI review. */
  reason?: string;
  merchantUrl?: string;
  /** A spending category suggestion; the AI review may file it differently. */
  category?: string;
  /** Default `usd`. */
  currency?: string;
}

/** A recurring payment: a reusable card locked to the merchant. Renewals at or under the approved price go through. */
export interface SubscriptionRequest {
  cardId: string;
  merchant: string;
  /** The price per cycle, in cents. */
  amountPerCycleCents: number;
  cadence: AgentCardCadence;
  reason?: string;
  merchantUrl?: string;
  category?: string;
}

/** A bank transfer to a vendor from the prepaid balance. */
export interface BillPayRequest {
  cardId: string;
  /** The vendor (`vendors()`). */
  vendorId: string;
  amountCents: number;
  /** The invoice number, used to catch duplicate bills. */
  invoiceRef?: string;
  reason?: string;
  /** The invoice's text, for the AI review. */
  invoiceText?: string;
}

export interface GetRequestOptions {
  /** Wait up to this many seconds (at most 60) for a decision; the answer comes early once it is decided. Default 0. */
  waitSeconds?: number;
  signal?: AbortSignal;
}

export interface WaitForDecisionOptions {
  /** Stop waiting after this many seconds and return the request as it is (still pending). Default 1800. */
  timeoutSeconds?: number;
  signal?: AbortSignal;
  /** Replaces the short pause between checks when the server answers early without a decision (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** The statuses that mean "not decided yet". */
export const PENDING_STATUSES: readonly AgentCardIntentStatus[] = ['PENDING_REVIEW', 'PENDING_APPROVAL'];

/** True while Autessa or a person is still deciding. */
export function isPending(request: Pick<AgentCardIntent, 'status'> | undefined): boolean {
  return !!request?.status && PENDING_STATUSES.includes(request.status);
}

const MAX_WAIT_SECONDS = 60;
/** Extra time on top of the long-poll before the HTTP request itself gives up. */
const LONG_POLL_SLACK_MS = 30_000;
/** The least time between two long-polls, so a server that answers early can't make the loop spin. */
const MIN_POLL_GAP_MS = 1_000;

const INSPECT = Symbol.for('nodejs.util.inspect.custom');

/**
 * The approved card, for code that fills a checkout. `number` and `cvc` are readable, but every way of
 * printing it (`String(details)`, `JSON.stringify(details)`, `console.log(details)`, spreading it) shows
 * only `•••• 4242`. Never send the number to a model or write it to a log.
 */
export class CardDetails {
  readonly #number: string;
  readonly #cvc: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly cardholderName: string | undefined;
  readonly billingPostalCode: string | undefined;
  /** The most this card will charge, in cents. */
  readonly limitCents: number | undefined;
  /** The merchant the card is locked to. */
  readonly merchant: string | undefined;

  constructor(raw: AgentCardDetails) {
    this.#number = String(raw.number ?? '').replace(/[\s-]/g, '');
    this.#cvc = String(raw.cvc ?? '');
    this.expMonth = Number(raw.expMonth ?? 0);
    this.expYear = Number(raw.expYear ?? 0);
    this.cardholderName = raw.cardholderName ?? undefined;
    this.billingPostalCode = raw.billingPostalCode ?? undefined;
    this.limitCents = raw.limitCents ?? undefined;
    this.merchant = raw.merchant ?? undefined;
  }

  /** The full card number. For filling a checkout only. */
  get number(): string {
    return this.#number;
  }

  /** The security code. For filling a checkout only. */
  get cvc(): string {
    return this.#cvc;
  }

  /** The last 4 digits. */
  get last4(): string {
    return this.#number.slice(-4);
  }

  /** `•••• 4242`. */
  get maskedNumber(): string {
    return `•••• ${this.last4}`;
  }

  /** The expiry as `MM/YY`. */
  get expiry(): string {
    return `${String(this.expMonth).padStart(2, '0')}/${String(this.expYear % 100).padStart(2, '0')}`;
  }

  toJSON(): Record<string, unknown> {
    return {
      number: this.maskedNumber,
      cvc: '•••',
      expMonth: this.expMonth,
      expYear: this.expYear,
      ...(this.cardholderName !== undefined ? { cardholderName: this.cardholderName } : {}),
      ...(this.billingPostalCode !== undefined ? { billingPostalCode: this.billingPostalCode } : {}),
      ...(this.limitCents !== undefined ? { limitCents: this.limitCents } : {}),
      ...(this.merchant !== undefined ? { merchant: this.merchant } : {}),
    };
  }

  toString(): string {
    const limit = this.limitCents !== undefined ? `, limit ${formatMoney(this.limitCents)}` : '';
    const merchant = this.merchant ? `, ${this.merchant}` : '';
    return `Card ${this.maskedNumber} exp ${this.expiry}${limit}${merchant}`;
  }

  [INSPECT](): string {
    return `CardDetails ${JSON.stringify(this.toJSON())}`;
  }
}

/**
 * Agent Cards: let an AI agent pay from your company's prepaid balance. The agent never holds a card up
 * front. It asks to pay, Autessa checks the request (card limits, your payment rules, optional AI review)
 * and answers APPROVED, PENDING_APPROVAL (a person was asked), DECLINED or FAILED. An approved purchase
 * gets a single-use card locked to the merchant and amount; a subscription gets a reusable card locked to
 * the merchant; a bill payment is sent as a bank transfer.
 *
 *   const cards = new AutessaCards();
 *   const [card] = await cards.listCards();
 *   let req = await cards.requestPurchase({ cardId: card.id!, merchant: 'Staples', amountCents: 19_500, reason: 'Printer paper' });
 *   req = await cards.waitForDecision(req.id!);
 *   if (req.status === 'APPROVED') await fillCheckout(page, await cards.cardDetails(req.id!));
 */
export class AutessaCards {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'cards');
  }

  /** The cards this key may pay with. */
  async listCards(): Promise<AgentCard[]> {
    const res = await this.client.post<AgentCardsResponse>('/clients/cards/cards', {});
    return res.cards ?? [];
  }

  /** What a card can pay right now: the balance, limited by the card's caps. */
  async balance(cardId: string): Promise<AgentCardBalance> {
    requireText(cardId, 'cardId');
    return withoutEnvelope(await this.client.post<AgentCardBalance>('/clients/cards/balance', { cardId }));
  }

  /** The bill-pay vendors this key may pay. Bank details show only their last 4 digits. */
  async vendors(): Promise<AgentCardVendor[]> {
    const res = await this.client.post<AgentCardVendorsResponse>('/clients/cards/vendors', {});
    return res.vendors ?? [];
  }

  /** Suggests a new bill-pay vendor by name. A person enters its bank details in Payments; its first payment always needs a person's approval. */
  async proposeVendor(name: string): Promise<AgentCardVendor> {
    requireText(name, 'name');
    const res = await this.client.post<AgentCardVendorResponse>('/clients/cards/vendors/propose', { name });
    if (!res.vendor) throw invalidResponse('vendors/propose', 'vendor');
    return res.vendor;
  }

  /** Asks to make a one-time purchase. Returns the request with its first decision. */
  async requestPurchase(req: PurchaseRequest): Promise<AgentCardIntent> {
    requireText(req.cardId, 'cardId');
    requireText(req.merchant, 'merchant');
    requireCents(req.amountCents, 'amountCents');
    return this.createIntent({
      cardId: req.cardId,
      type: 'PURCHASE',
      merchantName: req.merchant,
      amountCents: req.amountCents,
      ...optional({ merchantUrl: req.merchantUrl, currency: req.currency, items: req.items, reason: req.reason, category: req.category }),
    });
  }

  /** Asks to start a subscription. Renewals at or under `amountPerCycleCents` go through once approved. */
  async requestSubscription(req: SubscriptionRequest): Promise<AgentCardIntent> {
    requireText(req.cardId, 'cardId');
    requireText(req.merchant, 'merchant');
    requireCents(req.amountPerCycleCents, 'amountPerCycleCents');
    requireText(req.cadence, 'cadence');
    return this.createIntent({
      cardId: req.cardId,
      type: 'SUBSCRIPTION',
      merchantName: req.merchant,
      amountCents: req.amountPerCycleCents,
      cadence: req.cadence,
      ...optional({ merchantUrl: req.merchantUrl, reason: req.reason, category: req.category }),
    });
  }

  /** Asks to pay a vendor's bill by bank transfer from the balance. */
  async payBill(req: BillPayRequest): Promise<AgentCardIntent> {
    requireText(req.cardId, 'cardId');
    requireText(req.vendorId, 'vendorId');
    requireCents(req.amountCents, 'amountCents');
    return this.createIntent({
      cardId: req.cardId,
      type: 'BILL_PAY',
      vendorId: req.vendorId,
      amountCents: req.amountCents,
      ...optional({ invoiceRef: req.invoiceRef, reason: req.reason, invoiceText: req.invoiceText }),
    });
  }

  /** The request as it is now. With `waitSeconds`, waits (up to 60 s) for a decision first. */
  async getRequest(id: string, options: GetRequestOptions = {}): Promise<AgentCardIntent> {
    requireText(id, 'id');
    const waitSeconds = Math.max(0, Math.min(MAX_WAIT_SECONDS, Math.ceil(options.waitSeconds ?? 0)));
    const res = await this.client.post<AgentCardIntentResponse>(
      '/clients/cards/intents/get',
      waitSeconds > 0 ? { id, waitSeconds } : { id },
      {
        // The server holds the call open while it waits, so the HTTP timeout must outlast the wait.
        timeoutMs: Math.max(this.client.timeoutMs, waitSeconds * 1000 + LONG_POLL_SLACK_MS),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    return unwrapRequest(res, 'intents/get');
  }

  /**
   * Waits until the request is decided (anything but PENDING_REVIEW or PENDING_APPROVAL), or until
   * `timeoutSeconds` (default 1800) passes. Returns the request either way: check `isPending(request)`
   * to see whether it is still waiting for a person.
   */
  async waitForDecision(id: string, options: WaitForDecisionOptions = {}): Promise<AgentCardIntent> {
    const timeoutMs = Math.max(0, (options.timeoutSeconds ?? 1800) * 1000);
    const pause = options.sleep ?? ((ms: number) => defaultSleep(ms, options.signal));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = deadline - Date.now();
      const started = Date.now();
      const request = await this.getRequest(id, {
        waitSeconds: Math.min(MAX_WAIT_SECONDS, Math.max(0, Math.ceil(left / 1000))),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!isPending(request) || Date.now() >= deadline) return request;
      const took = Date.now() - started;
      if (took < MIN_POLL_GAP_MS) await pause(Math.min(MIN_POLL_GAP_MS - took, Math.max(0, deadline - Date.now())));
      if (Date.now() >= deadline) return request;
    }
  }

  /**
   * The approved card's details, for code that fills a checkout. Autessa hands them out once per request:
   * a second call fails with status 410. Never pass the result to a model or log it.
   */
  async cardDetails(id: string): Promise<CardDetails> {
    requireText(id, 'id');
    const res = await this.client.post<AgentCardDetails>('/clients/cards/intents/card', { id });
    if (!res || typeof res.number !== 'string' || !res.number) throw invalidResponse('intents/card', 'number');
    return new CardDetails(res);
  }

  /** Withdraws a request, or ends a subscription. */
  async cancel(id: string): Promise<AgentCardIntent> {
    requireText(id, 'id');
    return unwrapRequest(await this.client.post<AgentCardIntentResponse>('/clients/cards/intents/cancel', { id }), 'intents/cancel');
  }

  /** A short, model-safe description of a request. See the standalone `modelSummary`. */
  modelSummary(request: AgentCardIntent): string {
    return modelSummary(request);
  }

  private async createIntent(body: AgentCardCreateIntentRequest): Promise<AgentCardIntent> {
    return unwrapRequest(await this.client.post<AgentCardIntentResponse>('/clients/cards/intents', body), 'intents');
  }
}

const STATUS_WORDS: Record<AgentCardIntentStatus, string> = {
  PENDING_REVIEW: 'Being checked',
  PENDING_APPROVAL: 'Waiting for a person to approve',
  APPROVED: 'Approved',
  DECLINED: 'Declined',
  USED: 'Paid',
  EXPIRED: 'Expired',
  CANCELED: 'Canceled',
  FAILED: 'Failed',
};

const CADENCE_WORDS: Record<AgentCardCadence, string> = {
  WEEKLY: 'week',
  MONTHLY: 'month',
  QUARTERLY: 'quarter',
  YEARLY: 'year',
};

/**
 * A short description of a request that is safe to give a model: the status in plain words, the amount,
 * the merchant or vendor, the masked card summary and any decline reason. It never contains a card number
 * (anything that looks like one is removed).
 *
 *   Approved: purchase of $195.00 at Staples. card ready ••••4242, $195 limit, Staples. Request a1b2...
 */
export function modelSummary(request: AgentCardIntent): string {
  // Free text comes from merchants, people and the server: scrub each piece (never the request id).
  const text = (v: string | null | undefined): string | undefined => (v ? scrubCardNumbers(trimDot(v)) : undefined);
  const merchant = text(request.merchantName);
  const invoice = text(request.invoiceRef);
  const status = request.status ? STATUS_WORDS[request.status] ?? request.status : 'Unknown';
  const amount = typeof request.amountCents === 'number' ? formatMoney(request.amountCents, request.currency) : 'an amount';
  let what: string;
  if (request.type === 'BILL_PAY') {
    what = `bill payment of ${amount}${invoice ? ` for invoice ${invoice}` : ''}`;
  } else if (request.type === 'SUBSCRIPTION') {
    const per = request.cadence ? `/${CADENCE_WORDS[request.cadence] ?? String(request.cadence).toLowerCase()}` : ' per cycle';
    what = `subscription of ${amount}${per}${merchant ? ` at ${merchant}` : ''}`;
  } else {
    what = `purchase of ${amount}${merchant ? ` at ${merchant}` : ''}`;
  }
  const parts = [`${status}: ${what}.`];
  if (request.status === 'APPROVED' && request.type === 'BILL_PAY') parts.push('The payment was sent.');
  const card = text(request.cardSummary);
  if (card) parts.push(`${card}.`);
  const reason = text(request.declineReason);
  if (reason) parts.push(`Reason: ${reason}.`);
  if (request.status === 'PENDING_APPROVAL') parts.push('A person was asked to approve it.');
  if (request.id) parts.push(`Request ${request.id}.`);
  return parts.join(' ');
}

/**
 * Replaces anything that looks like a card number (13 to 19 digits, single spaces or dashes allowed) with a
 * placeholder. Digits inside a longer token, such as an id like `12345678-1234-1234-abcd-...`, are left alone.
 */
export function scrubCardNumbers(text: string): string {
  return text.replace(/(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g, '[card number removed]');
}

export { cardTools, CARD_TOOL_NAMES, type CardTool, type CardToolName, type CardToolsOptions } from './tools';

/** `$195.00`. Falls back to `195.00 XYZ` for a currency the runtime doesn't know. */
export function formatMoney(cents: number, currency = 'usd'): string {
  const code = (currency || 'usd').toUpperCase();
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${code}`;
  }
}

function trimDot(s: string): string {
  return s.trim().replace(/[.\s]+$/, '');
}

function optional<T extends Record<string, unknown>>(fields: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) (out as Record<string, unknown>)[k] = v;
  return out;
}

function withoutEnvelope<T extends { errors?: unknown; sessionToken?: unknown }>(res: T): T {
  const { errors: _e, sessionToken: _s, ...rest } = res ?? ({} as T);
  return rest as T;
}

function unwrapRequest(res: AgentCardIntentResponse, route: string): AgentCardIntent {
  if (!res?.request || typeof res.request.id !== 'string') throw invalidResponse(route, 'request');
  return res.request;
}

function invalidResponse(route: string, field: string): AutessaError {
  return new AutessaError({ status: 0, code: 'invalid_response', message: `cards/${route} did not return a ${field}.` });
}

function requireText(value: unknown, name: string): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AutessaError({ status: 0, code: 'bad_request', message: `${name} is required.` });
  }
}

function requireCents(value: unknown, name: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new AutessaError({ status: 0, code: 'bad_request', message: `${name} must be a whole number of cents above 0.` });
  }
}
