# @autessa/cards

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Let your AI agent pay for things without ever holding a card number. For developers whose agents buy supplies, start subscriptions or pay vendor bills: the agent asks to pay, Autessa checks the request against the card's limits, your payment rules and (optionally) an AI review, and a person approves it from a push notification when your rules say so. An approved purchase gets a single-use card locked to the merchant and amount; a subscription gets a reusable card locked to the merchant; a bill payment is sent as a bank transfer. Everything is paid from your company's prepaid balance.

## Quickstart

**1. Install**

```bash
npm install @autessa/cards
```

**2. Set your key.** A company admin creates an API key in Settings > API keys with "Pay with Agent Cards" turned on, then binds a card to that key in Agent Cards ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Ask to pay, wait for the decision, check out**

```ts
import { AutessaCards } from '@autessa/cards';
import { fillCheckout } from '@autessa/cards/playwright';

const cards = new AutessaCards();
const [card] = await cards.listCards();

let request = await cards.requestPurchase({
  cardId: card!.id!,
  merchant: 'Staples',
  amountCents: 19_500,
  items: [{ name: 'Copy paper, 10 reams', quantity: 1, unitPriceCents: 19_500 }],
  reason: 'The office is out of printer paper.',
});
request = await cards.waitForDecision(request.id!);
console.log(cards.modelSummary(request));

if (request.status === 'APPROVED') {
  const details = await cards.cardDetails(request.id!); // handed out once per request
  await fillCheckout(page, details);                      // your Playwright page, on the checkout step
}
```

Expected output, once it is approved:

```
Approved: purchase of $195.00 at Staples. card ready ••••4242, $195 limit, Staples. Request 6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b.
```

## Keep the card number away from the model

- Give the model only `modelSummary(request)`: the status in plain words, the amount, the merchant or vendor, the masked card summary and any decline reason. It never contains a card number.
- `cardDetails(id)` is for code that fills a checkout. Autessa hands the details out once per request; a second call fails with status 410.
- The `CardDetails` it returns prints masked everywhere: `String(details)`, `JSON.stringify(details)`, `console.log(details)` and spreading it all show `•••• 4242` and `•••`. Only `details.number` and `details.cvc` read the real values.
- `fillCheckout` never logs or returns the values it types.

The framework adapters (`@autessa/ai-sdk`, `@autessa/langchain`, `@autessa/mcp-tools`) give the model Agent Cards tools that return only these summaries.

## Tools for a model

`cardTools(cards, options?)` returns the Agent Cards tools in no particular framework, each with a `name`, `description`, JSON Schema `inputSchema` and `run(args)` that answers in model-safe text. The adapters wrap these; use them directly for any other framework.

| Tool | |
|---|---|
| `request_purchase` | Ask to buy something once |
| `request_subscription` | Ask to start a recurring payment |
| `pay_bill` | Ask to pay a vendor's invoice |
| `check_payment_request` | Waits a while (`checkWaitSeconds`, default 60) for the decision; says to call again if it is still pending |
| `cancel_payment_request` | Withdraw a request, or end a subscription |
| `list_payment_cards`, `card_balance` | The cards and their limits; what a card can pay now |
| `list_vendors`, `propose_vendor` | Bill-pay vendors; suggest a new one |

Options: `cardId` (the card to use when the model doesn't name one; by default the key's only card), `checkWaitSeconds`, `only`, `exclude`. A refused request (a bad argument, a declined payment, details already handed out) comes back as text the model can act on; key, permission and server problems throw.

## Reference

| Method | |
|---|---|
| `new AutessaCards(client?)` | Reads `AUTESSA_API_KEY`, or takes an `AutessaClient` or client options |
| `listCards()` | The cards this key may pay with, with their limits and what they've spent |
| `balance(cardId)` | `{ spendableCents, balanceCents, leftTodayCents?, leftThisMonthCents?, ... }`: the most one payment could be right now |
| `requestPurchase({ cardId, merchant, amountCents, items?, reason?, merchantUrl?, category?, currency? })` | A one-time buy. Returns the request with its first decision |
| `requestSubscription({ cardId, merchant, amountPerCycleCents, cadence, reason?, merchantUrl?, category? })` | `cadence` is `WEEKLY`, `MONTHLY`, `QUARTERLY` or `YEARLY`. Renewals at or under the approved price go through |
| `payBill({ cardId, vendorId, amountCents, invoiceRef?, reason?, invoiceText? })` | A bank transfer to a vendor. `invoiceRef` catches duplicate bills |
| `getRequest(id, { waitSeconds? })` | The request now, or after waiting up to 60 s for a decision |
| `waitForDecision(id, { timeoutSeconds?, signal? })` | Waits (default 1800 s) until it is decided, then returns it. Still pending at the timeout? It returns the pending request; check `isPending(request)` |
| `cardDetails(id)` | The approved card, once: `number`, `cvc`, `expMonth`, `expYear`, `cardholderName`, `billingPostalCode`, `limitCents`, `merchant` |
| `cancel(id)` | Withdraws a request, or ends a subscription |
| `vendors()` / `proposeVendor(name)` | Bill-pay vendors (bank details show only the last 4 digits); suggest a new one by name: a person enters its bank details in Payments, and its first payment always needs a person's approval |
| `modelSummary(request)` | A short, model-safe description of a request |

Statuses: `PENDING_REVIEW` (being checked), `PENDING_APPROVAL` (a person was asked), `APPROVED` (a card is ready, or the bill payment was sent; a live subscription stays `APPROVED`), `DECLINED` (see `declineReason`), `USED` (the purchase was charged), `EXPIRED`, `CANCELED` and `FAILED`.

Amounts are whole cents. Errors carry the server's plain-language message (for example "This card isn't bound to this key.") as an `AutessaError`: `ValidationError` for 400 and 422, `PermissionError` for 403, `NotFoundError` for 404, and status 409 when Agent Cards isn't turned on or the request can't change now.

## Fill a checkout with Playwright

`@autessa/cards/playwright` fills the card number, expiry (one `MM/YY` box, or month and year fields), security code, cardholder name and billing postal code. It looks in the page and in every frame, so card fields that common payment forms put in their own iframe are found too. Install Playwright yourself (`playwright`, `playwright-core` or `@playwright/test`); it is an optional peer.

```ts
const { filled, missing } = await fillCheckout(page, details, {
  selectors: { number: '#card-number' }, // optional: your own selectors for any field
});
if (missing.length) throw new Error(`Checkout fields not found: ${missing.join(', ')}`);
```

`filled` and `missing` hold field names only, never values. Review the page before you submit it.

## License

Apache-2.0.
