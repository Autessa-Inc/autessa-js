# @autessa/bank

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa app's credential or a poweruser key (**Developer → Poweruser keys**): see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Bank accounts and Payments for Autessa apps. Read the bank accounts, balances and transactions of the bank connections you may use, and the transfers on them.

## How access works

A bank connection is a normal Autessa connector.

- **Connecting a bank.** A signed-in company member connects one on the Autessa Connectors tab. This package, the CLI and scripts have no way to link a bank, exchange a token or read one. The same bank account can't be connected twice in one company: the second try is refused with `ALREADY_CONNECTED` and the name of the person who connected it, so ask them to share it.
- **Using a connection.** The same rule as every connector: its owner, the people and teams it is shared with, the apps it is shared with (`connector.shareWithApp`), and everyone when it is shared with the whole company. Share it on the Connectors tab.
- **Who can call.** Any credential that acts as a person: an app's credential (as its signed-in member, or as the visitor, who uses what is shared with the app or the company) or a poweruser key (as its owner). A connection the caller may not use answers `CONNECTOR_NOT_FOUND`, the same as one that doesn't exist.
- **Scripts only.** Full account and routing numbers (`bank.authNumbers`) and moving money (`payments.*`) are calls in a tool's script, never on this API.
- **Account numbers.** Every answer carries only the last 4 digits.

## Quickstart

```ts
import { Bank, Payments } from '@autessa/bank';

const bank = new Bank({ apiKey: appCredentialJwt });
const [connection] = await bank.list();              // the connections you may use
const accounts = await bank.accounts(connection.connectorId);
const added = [], modified = [], removed = [];
let cursor: string | undefined;
let page;
do {
  page = await bank.transactionsSync(connection.connectorId, { cursor, count: 200 });
  added.push(...page.added); modified.push(...page.modified); removed.push(...page.removed);
  cursor = page.nextCursor;
} while (page.hasMore);
// Save the last page.nextCursor: the cursor is yours, and Autessa doesn't keep it for you.

const payments = new Payments({ apiKey: appCredentialJwt });
const recent = await payments.transfers.list({ limit: 20 });   // transfers on the connections you may use
```

## Methods

| Method | Route |
|---|---|
| `bank.list()` | `/autessa_poweruser/connectors/bank/list` |
| `bank.accounts(connectorId, { refresh? })` | `/autessa_poweruser/connectors/bank/accounts` |
| `bank.balances(connectorId, { accountIds?, live? })` | `/autessa_poweruser/connectors/bank/balances` |
| `bank.transactionsSync(connectorId, { cursor?, count? })` | `/autessa_poweruser/connectors/bank/transactions/sync` |
| `bank.identityMatch(connectorId, { accountId, legalName?, email?, phone?, address? })` | `/autessa_poweruser/connectors/bank/identity/match` (scores only) |
| `payments.transfers.list({ limit? })` | `/autessa_poweruser/payments/transfers/list` |
| `payments.transfers.get(transferId)` | `/autessa_poweruser/payments/transfers/get` |
| `payments.transfers.events({ afterId?, limit? })` | `/autessa_poweruser/payments/transfers/events` |

A `connectorId` is the sqid that `list()` and `connector.listConnectors()` give. The older numeric id still works.

## Errors

A refusal raises an `AutessaError` whose `code` is the platform's: `NOT_ENABLED`, `NOT_ALLOWED`, `CONNECTOR_NOT_FOUND`, `NEEDS_RECONNECT`, `PENDING_EXPIRATION`, `NOT_READY`, `CURSOR_RESET`, `RATE_LIMITED`, `UNAVAILABLE`, `TRANSFER_NOT_ENABLED`, `DECLINED`, `BAD_INPUT`, `BANK_ERROR` or `NOT_FOUND`.

```ts
try {
  await bank.balances(connectorId);
} catch (e) {
  if (e instanceof AutessaError && e.code === 'CONNECTOR_NOT_FOUND') console.log('Ask the owner to share the connection with you or this app.');
  if (e instanceof AutessaError && e.code === 'NEEDS_RECONNECT') console.log('The owner reconnects it on the Connectors tab.');
}
```

## Test locally

`autessa-cdk test` and `autessa-cdk dev` fake the bank. A test file's `bank` lists the connections, their accounts and transactions, and who each is shared with, so tools that use `bank.*` and `payments.*` and apps that use this package run with no Plaid and no bank. See [Test locally](https://github.com/Autessa-Inc/autessa-js/blob/main/docs/cdk-reference.md#test-locally).

## License

Apache-2.0.
