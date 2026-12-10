import { AutessaError, type AgentCard, type AgentCardBalance, type AgentCardVendor } from '@autessa/core';
import { type AutessaCards, formatMoney, isPending, modelSummary, scrubCardNumbers } from './index';

/**
 * Agent Cards as model tools, in no particular framework. The adapters (`@autessa/ai-sdk`,
 * `@autessa/langchain`, `@autessa/mcp-tools`) wrap these, so every framework gives the model the same
 * tools and the same answers. Every answer is short plain text built from masked summaries: no tool
 * ever returns a card number or security code.
 */

/** The tool names, in the order `cardTools` returns them. */
export const CARD_TOOL_NAMES = [
  'request_purchase',
  'request_subscription',
  'pay_bill',
  'check_payment_request',
  'cancel_payment_request',
  'list_payment_cards',
  'card_balance',
  'list_vendors',
  'propose_vendor',
] as const;

export type CardToolName = (typeof CARD_TOOL_NAMES)[number];

/** One tool: its definition (JSON Schema input) and how to run it. */
export interface CardTool {
  name: CardToolName;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  /** True for tools that only read. */
  readOnly: boolean;
  /** Runs the tool and returns the model-safe text answer. Throws for key, permission and server problems. */
  run(args: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<string>;
}

export interface CardToolsOptions {
  /** The card to use when the model doesn't name one. Default: the key's only card, if it has exactly one. */
  cardId?: string;
  /** How long `check_payment_request` waits for a person's decision before it tells the model to check again, in seconds. Default 60. */
  checkWaitSeconds?: number;
  /** Only these tools. */
  only?: readonly string[];
  /** Leave these tools out. */
  exclude?: readonly string[];
}

/**
 * Statuses where Autessa refused the input or the request's state, in plain language the model can act
 * on (a bad argument, an unknown id, a request that can't change now, details already handed out, a refused
 * payment). They come back as text; key, permission, budget, rate-limit and server errors still throw.
 */
const ANSWERABLE_STATUSES = new Set([0, 400, 404, 409, 410, 422]);

const S = { type: 'string' } as const;
const CENTS = { type: 'integer', minimum: 1 } as const;
const cardIdProp = { ...S, description: 'The card to pay with, from list_payment_cards. Leave out when there is only one card.' };
const requestIdProp = { ...S, description: 'The request id that request_purchase, request_subscription or pay_bill returned.' };
const NEVER_SHOWN = 'You never see the card number: approved card details go straight to the checkout code.';

function schema(properties: Record<string, unknown>, required: string[] = []): CardTool['inputSchema'] {
  return { type: 'object', properties, required, additionalProperties: false };
}

function badArg(message: string): AutessaError {
  return new AutessaError({ status: 0, code: 'bad_request', message });
}

function str(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || !v.trim()) throw badArg(`"${name}" is required.`);
  return v.trim();
}

function optStr(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string') throw badArg(`"${name}" must be text.`);
  return v;
}

function cents(args: Record<string, unknown>, name: string): number {
  const v = args[name];
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw badArg(`"${name}" must be a whole number of cents above 0 (for example 1950 for $19.50).`);
  return v;
}

/** What to tell the model next, after a request's summary. */
function nextStep(request: Parameters<typeof modelSummary>[0]): string {
  if (isPending(request)) return ' Call check_payment_request with this request id to wait for the decision.';
  if (request.status === 'APPROVED' && request.type !== 'BILL_PAY') return ` The card is ready for checkout. ${NEVER_SHOWN}`;
  if (request.status === 'DECLINED') return ' Do not ask for the same payment again unless something changes; tell the user why it was declined.';
  return '';
}

function money(c: number | null | undefined): string | undefined {
  return typeof c === 'number' ? formatMoney(c) : undefined;
}

function cardLine(c: AgentCard): string {
  const facts = [
    c.status ?? 'ACTIVE',
    c.mode === 'REUSABLE' ? 'reusable card' : 'a single-use card per purchase',
    c.billPayEnabled ? 'bill pay on' : 'bill pay off',
  ];
  const caps: Array<[string, number | null | undefined]> = [
    ['per payment', c.perPaymentCapCents],
    ['a day', c.dailyCapCents],
    ['a month', c.monthlyCapCents],
    ['in total', c.lifetimeCapCents],
  ];
  for (const [label, v] of caps) if (typeof v === 'number') facts.push(`up to ${formatMoney(v)} ${label}`);
  if (typeof c.spentThisMonthCents === 'number') facts.push(`${formatMoney(c.spentThisMonthCents)} spent this month`);
  if (typeof c.approvalThresholdCents === 'number') facts.push(`a person approves payments over ${formatMoney(c.approvalThresholdCents)}`);
  if (c.allowedMerchants?.length) facts.push(`only at ${c.allowedMerchants.join(', ')}`);
  return `- ${c.name ?? 'Card'} (id ${c.id}): ${facts.join(', ')}.`;
}

function balanceText(b: AgentCardBalance): string {
  const parts = [`Can pay up to ${formatMoney(b.spendableCents ?? 0)} in one payment right now.`];
  const left: string[] = [];
  if (money(b.leftTodayCents)) left.push(`${money(b.leftTodayCents)} today`);
  if (money(b.leftThisMonthCents)) left.push(`${money(b.leftThisMonthCents)} this month`);
  if (money(b.leftLoadedCents)) left.push(`${money(b.leftLoadedCents)} in total`);
  if (left.length) parts.push(`Left on the card: ${left.join(', ')}.`);
  if (money(b.perPaymentCapCents)) parts.push(`Per-payment cap: ${money(b.perPaymentCapCents)}.`);
  if (typeof b.balanceCents === 'number') parts.push(`Company balance: ${formatMoney(b.balanceCents)}.`);
  return parts.join(' ');
}

function vendorLine(v: AgentCardVendor): string {
  const status =
    v.status === 'PENDING_DETAILS' ? 'waiting for a person to add bank details (it can\'t be paid yet)' : v.status === 'ARCHIVED' ? 'archived (it can\'t be paid)' : 'ready to pay';
  const account = v.accountLast4 ? `, account ••••${v.accountLast4}` : '';
  const first = v.firstPaidAt ? '' : ', never paid before (the first payment needs a person\'s approval)';
  return `- ${v.name ?? 'Vendor'} (id ${v.id}): ${status}${account}${first}.`;
}

/**
 * The Agent Cards tools, ready to wrap in any framework. Every answer is plain text that is safe to give
 * a model; refused requests (a bad argument, a declined or failed payment, details already handed out)
 * come back as text too, so the model can explain or adjust. Key, permission and server problems throw.
 */
export function cardTools(cards: AutessaCards, options: CardToolsOptions = {}): CardTool[] {
  const checkWait = Math.max(0, options.checkWaitSeconds ?? 60);

  async function cardIdFor(args: Record<string, unknown>): Promise<string> {
    const given = optStr(args, 'cardId') ?? options.cardId;
    if (given) return given;
    const list = (await cards.listCards()).filter((c) => c.status !== 'CLOSED');
    if (list.length === 1 && list[0]!.id) return list[0]!.id;
    if (!list.length) throw badArg('This key has no cards. Ask a company admin to bind an Agent Card to it.');
    throw badArg('This key has more than one card: pass "cardId" (see list_payment_cards).');
  }

  const defs: Array<Omit<CardTool, 'run'> & { run(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> }> = [
    {
      name: 'request_purchase',
      title: 'Ask to make a purchase',
      description:
        'Ask to buy something once. Autessa checks it against the card\'s limits and your company\'s rules, and may ask a person to approve it. ' +
        `If approved, a single-use card locked to this merchant and amount is ready for checkout. ${NEVER_SHOWN} Amounts are in cents.`,
      inputSchema: schema(
        {
          merchant: { ...S, description: 'The store, as it will appear on the charge.' },
          amountCents: { ...CENTS, description: 'The total in cents, including tax and shipping (1950 is $19.50).' },
          reason: { ...S, description: 'Why you are buying it. People approving it read this.' },
          items: {
            type: 'array',
            description: 'What is being bought.',
            items: {
              type: 'object',
              properties: { name: S, quantity: { type: 'integer', minimum: 1 }, unitPriceCents: { type: 'integer', minimum: 0 } },
              required: ['name'],
            },
          },
          merchantUrl: { ...S, description: 'The store\'s website.' },
          category: { ...S, description: 'A spending category, for example "office supplies".' },
          cardId: cardIdProp,
        },
        ['merchant', 'amountCents', 'reason'],
      ),
      readOnly: false,
      async run(args) {
        const merchantUrl = optStr(args, 'merchantUrl');
        const category = optStr(args, 'category');
        const items = Array.isArray(args['items']) ? (args['items'] as Parameters<AutessaCards['requestPurchase']>[0]['items']) : undefined;
        const r = await cards.requestPurchase({
          cardId: await cardIdFor(args),
          merchant: str(args, 'merchant'),
          amountCents: cents(args, 'amountCents'),
          reason: str(args, 'reason'),
          ...(items ? { items } : {}),
          ...(merchantUrl ? { merchantUrl } : {}),
          ...(category ? { category } : {}),
        });
        return modelSummary(r) + nextStep(r);
      },
    },
    {
      name: 'request_subscription',
      title: 'Ask to start a subscription',
      description:
        'Ask to start a recurring payment with a merchant. If approved, a reusable card locked to this merchant is ready for checkout, and renewals at or under the approved price go through. ' +
        `${NEVER_SHOWN} Amounts are in cents.`,
      inputSchema: schema(
        {
          merchant: { ...S, description: 'The merchant, as it will appear on the charge.' },
          amountPerCycleCents: { ...CENTS, description: 'The price per cycle in cents (1500 is $15.00).' },
          cadence: { ...S, enum: ['WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'], description: 'How often it renews.' },
          reason: { ...S, description: 'Why it is needed. People approving it read this.' },
          merchantUrl: { ...S, description: 'The merchant\'s website.' },
          category: { ...S, description: 'A spending category, for example "software".' },
          cardId: cardIdProp,
        },
        ['merchant', 'amountPerCycleCents', 'cadence', 'reason'],
      ),
      readOnly: false,
      async run(args) {
        const cadence = str(args, 'cadence').toUpperCase();
        if (!['WEEKLY', 'MONTHLY', 'QUARTERLY', 'YEARLY'].includes(cadence)) throw badArg('"cadence" must be WEEKLY, MONTHLY, QUARTERLY or YEARLY.');
        const merchantUrl = optStr(args, 'merchantUrl');
        const category = optStr(args, 'category');
        const r = await cards.requestSubscription({
          cardId: await cardIdFor(args),
          merchant: str(args, 'merchant'),
          amountPerCycleCents: cents(args, 'amountPerCycleCents'),
          cadence: cadence as 'WEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'YEARLY',
          reason: str(args, 'reason'),
          ...(merchantUrl ? { merchantUrl } : {}),
          ...(category ? { category } : {}),
        });
        return modelSummary(r) + nextStep(r);
      },
    },
    {
      name: 'pay_bill',
      title: 'Ask to pay a bill',
      description:
        'Ask to pay a vendor\'s invoice by bank transfer from the company balance. The vendor must be one from list_vendors. ' +
        'Autessa checks it (limits, duplicate invoices, new vendors) and may ask a person to approve it. Amounts are in cents.',
      inputSchema: schema(
        {
          vendorId: { ...S, description: 'The vendor, from list_vendors.' },
          amountCents: { ...CENTS, description: 'The amount in cents (42000 is $420.00).' },
          invoiceRef: { ...S, description: 'The invoice number. Used to catch paying the same bill twice.' },
          reason: { ...S, description: 'What the bill is for. People approving it read this.' },
          invoiceText: { ...S, description: 'The invoice\'s text, if you have it, for the review.' },
          cardId: cardIdProp,
        },
        ['vendorId', 'amountCents', 'invoiceRef'],
      ),
      readOnly: false,
      async run(args) {
        const reason = optStr(args, 'reason');
        const invoiceText = optStr(args, 'invoiceText');
        const r = await cards.payBill({
          cardId: await cardIdFor(args),
          vendorId: str(args, 'vendorId'),
          amountCents: cents(args, 'amountCents'),
          invoiceRef: str(args, 'invoiceRef'),
          ...(reason ? { reason } : {}),
          ...(invoiceText ? { invoiceText } : {}),
        });
        return modelSummary(r) + nextStep(r);
      },
    },
    {
      name: 'check_payment_request',
      title: 'Check a payment request',
      description:
        'Check a payment request, waiting a while for a person to decide if it is still pending. If it is still waiting when this returns, call it again to keep waiting.',
      inputSchema: schema({ requestId: requestIdProp }, ['requestId']),
      readOnly: true,
      async run(args, signal) {
        const r = await cards.waitForDecision(str(args, 'requestId'), { timeoutSeconds: checkWait, ...(signal ? { signal } : {}) });
        if (isPending(r)) return `${modelSummary(r)} It is still waiting: call check_payment_request again with the same request id.`;
        return modelSummary(r) + nextStep(r);
      },
    },
    {
      name: 'cancel_payment_request',
      title: 'Cancel a payment request',
      description: 'Withdraw a payment request you no longer need, or end a subscription.',
      inputSchema: schema({ requestId: requestIdProp }, ['requestId']),
      readOnly: false,
      async run(args) {
        return modelSummary(await cards.cancel(str(args, 'requestId')));
      },
    },
    {
      name: 'list_payment_cards',
      title: 'List payment cards',
      description: 'List the Agent Cards you may pay with, with their limits. Card numbers are never shown.',
      inputSchema: schema({}),
      readOnly: true,
      async run() {
        const list = await cards.listCards();
        if (!list.length) return 'No cards. Ask a company admin to bind an Agent Card to this key.';
        return `Cards you may pay with:\n${list.map(cardLine).join('\n')}`;
      },
    },
    {
      name: 'card_balance',
      title: 'Check a card’s balance',
      description: 'How much a card can pay right now: the company balance, limited by the card\'s caps.',
      inputSchema: schema({ cardId: cardIdProp }),
      readOnly: true,
      async run(args) {
        return balanceText(await cards.balance(await cardIdFor(args)));
      },
    },
    {
      name: 'list_vendors',
      title: 'List bill-pay vendors',
      description: 'List the vendors pay_bill can pay. Bank details show only their last 4 digits.',
      inputSchema: schema({}),
      readOnly: true,
      async run() {
        const list = await cards.vendors();
        if (!list.length) return 'No vendors yet. Suggest one with propose_vendor.';
        return `Vendors:\n${list.map(vendorLine).join('\n')}`;
      },
    },
    {
      name: 'propose_vendor',
      title: 'Suggest a new vendor',
      description:
        'Suggest a new bill-pay vendor by name when the one you need is not in list_vendors. A person adds its bank details before it can be paid, and its first payment always needs a person\'s approval.',
      inputSchema: schema({ name: { ...S, description: 'The vendor\'s business name.' } }, ['name']),
      readOnly: false,
      async run(args) {
        const v = await cards.proposeVendor(str(args, 'name'));
        return `Suggested ${v.name ?? 'the vendor'} (id ${v.id}). A person must add its bank details before pay_bill can pay it; its first payment needs a person's approval.`;
      },
    },
  ];

  return defs
    .filter((d) => (!options.only || options.only.includes(d.name)) && !options.exclude?.includes(d.name))
    .map((d) => ({
      name: d.name,
      title: d.title,
      description: d.description,
      inputSchema: d.inputSchema,
      readOnly: d.readOnly,
      async run(args: Record<string, unknown>, runOptions: { signal?: AbortSignal } = {}): Promise<string> {
        try {
          return scrubCardNumbers(await d.run(args ?? {}, runOptions.signal));
        } catch (err) {
          if (err instanceof AutessaError && ANSWERABLE_STATUSES.has(err.status)) {
            return `Couldn't ${d.title.toLowerCase()}: ${scrubCardNumbers(err.message)}`;
          }
          throw err;
        }
      },
    }));
}
