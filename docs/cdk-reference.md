# Autessa CDK reference

The full reference for [`@autessa/cdk`](../packages/cdk). Start with the [quickstart](../packages/cdk/README.md).

- [Agents in code](#agents-in-code)
- [Test locally](#test-locally)
- [Commands](#commands)
- [Project layout](#project-layout)
- [Constructs](#constructs)
- [Deploy keys](#deploy-keys)
- [Saved payments, caller checks and app keys](#saved-payments-caller-checks-and-app-keys)
- [Settings that differ by tenant](#settings-that-differ-by-tenant)
- [Stages and fanout](#stages-and-fanout)
- [App settings and role permissions](#app-settings-and-role-permissions)
- [Existing resources and dropped columns](#existing-resources-and-dropped-columns)
- [Bring an existing app under a repo](#bring-an-existing-app-under-a-repo)
- [References in scripts and apps](#references-in-scripts-and-apps)
- [Use it from code](#use-it-from-code)

## Agents in code

An agent in a few lines, run here against the project's tools, then deployed unchanged:

```bash
npx autessa-cdk init agent order-helper   # a working project in ./order-helper
cd order-helper
npx autessa-cdk test                      # offline: the model is stubbed
npx autessa-cdk chat OrderHelper          # Autessa answers as it would the deployed agent; the tools run here
npx autessa-cdk diff --stage dev
npx autessa-cdk deploy --stage dev
```

`init agent <name>` writes `autessa.config.ts` (one `Agent` with its firewall config, and one `Tool` in `tools/lookup.as`), `autessa.stages.yaml` with a `dev` stage, `tests/agent.test.yaml` and a README. It never overwrites a file that is already there.

```ts
const lookup = new Tool(project, 'Lookup', { source: 'tools/lookup.as', description: 'Look up an order by id', inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } } });
new Agent(project, 'OrderHelper', {
  instructions: 'You help customers with their orders. Look the order up before you answer.',
  model: 'small',                                   // 'small', 'large', or a model slug from the catalog
  tools: [lookup],
  firewall: { userInputs: { promptInjection: 'BLOCK' } },                 // every other check only records, or is off
});
```

The shorthand writes the platform's agent settings (`agentInstructions`, `model` or `customModel`, `agentType: SIMPLE`, `memory`). Anything else goes in `agent: { ... }`, and a key set there wins over the shorthand.

**Chat locally.** `chat <AgentLogicalId>` runs the agent here, and it behaves as the deployed agent would. Each turn goes to Autessa with the agent's settings exactly as the project defines them, the conversation, the tools' schemas and the variables' values (each default; `chat` runs no stage). Autessa answers the turn the same way it answers one for the deployed agent: same instructions and variables, same model (yours too, through `customModel`). The agent's firewall config isn't used here; `chat --stage` uses it. Only the tool calls run here, in the local runner, and each is printed as it runs. The loop ends at a reply with no tool calls, or at the agent's `maxIterations` (default 30).

- The key is `AUTESSA_API_KEY`, else `AUTESSA_DEPLOY_KEY` when it has "Run agents locally". A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works when a company admin made it (you are one in the company you get when you sign up); so does an API key with the "Run agents locally" permission (Settings → API keys). Neither key goes into project files.
- `--as-user <email>` sets the signed-in app user the agent sees, for agents that read it.
- `--stub` runs without a key: replies come from the dev seed's stubs, or a placeholder. `--message <text>` sends one message and exits.
- Some agents only run in a tenant: ones that search a knowledge table, use an MCP server, or call built-in tools such as email or the phone keypad. For those, chat stops with: `This agent uses features that run only in Autessa. Run it with --stage <name> to chat with it in that stage's tenant.`

**Chat in a stage's tenant.** `chat <AgentLogicalId> --stage <name>` chats with the agent in that stage's tenant, where its tools, knowledge table and MCP server are the ones you deployed there and run in Autessa. It uses the stage's deploy key, which needs the "Chat with agents from your machine" permission. The first time, it creates an agent named `local-harness-agent` in the tenant; after that it gives that agent the settings of whichever agent you chat with. Nothing is deployed: deploy history and rollback don't change. Deploy the project to the stage first, so the agent's tools are there. The output is the same as local chat: the reply, and any tool calls the response reports.

`dev` runs agents on Autessa's models when a key is set, and on stubs otherwise (it says which). `test` keeps agents stubbed, so tests stay offline and repeatable, unless a test file or case sets `models: autessa`.

In a test, `run` can name an agent, with `inputs: { message: ... }`. Each model turn is answered by an `agents` stub; `when.turn` picks the turn, and a reply can call tools:

```yaml
- name: the agent looks the order up, then answers
  run: OrderHelper
  inputs: { message: "Where is my order A1001?" }
  stubs:
    agents:
      - when: { agent: OrderHelper, turn: 1 }
        reply: { toolCalls: [{ name: Lookup, arguments: { orderId: A1001 } }] }
      - when: { agent: OrderHelper, turn: 2 }
        reply: Order A1001 has shipped.
  expect:
    responseText: { $contains: shipped }
    calls: { tool: { contains: [{ tool: Lookup, inputs: { orderId: A1001 } }] } }
```

A stub reply can also be `{ blocked: true, safeReply }` or `{ error: { code, message } }`. In code: `h.runAgent('OrderHelper', 'Where is A1001?')` (see [Tests in code](#test-locally)).

## Test locally

Run a project's tools, click through its apps, and catch deploy failures on your own machine, with no account, keys or network.

**Quickstart**

1. Add a test file, `tests/refunds.test.yaml`:

   ```yaml
   name: Refunds
   clock: 2026-03-01T12:00:00Z
   seed:
     Orders:
       - { orderId: A1, customerEmail: ana@example.test, total: 20 }
   cases:
     - name: a recent order can be refunded
       run: CheckRefundEligibility
       inputs: { total: 20, daysSinceDelivery: 3 }
       expect:
         response: { eligible: true, needsApproval: false }
   ```

2. Run it:

   ```bash
   npx autessa-cdk test
   ```

   ```
   Refunds
     ok   a recent order can be refunded

   1 passed, 0 failed
   ```

3. Before you deploy, check for what a deploy would refuse:

   ```bash
   npx autessa-cdk test --before-deploy
   ```

4. Click through your apps, with sample data from `autessa.dev.yaml`:

   ```bash
   npx autessa-cdk dev
   ```

**What the fake gives your tools**

| Your code uses | Locally |
|---|---|
| Tables | In-memory, built from your `Table` definitions: column types, required columns, select options, append-only, masked columns, row security |
| `tools.invokeById`, `tools.invokeAll` | Calls between project tools, through `{{ref:<logicalId>}}`. Nested tools inherit the caller's variables |
| Table triggers | A tool trigger runs after the tool that wrote the row |
| `variables`, `response`, `console` | As on the platform: inputs arrive as strings, and logs are captured |
| `secrets.*` | Values come from `.env.test`, by the name in your `SecretRef` (`carrier-api-token=...`). Keep this file out of git |
| `llm`, `agents`, `api.*`, SMS, email, `autessa.*` | Stubs you define. Every call is recorded, and a call nothing answers fails as a failed call would |
| `bank.*`, `payments.*` | A fake bank from the test's `bank`: connections, accounts, transactions and who each connection is shared with. The normal connector rule, idempotent transfers and the platform's error codes apply (see below) |
| `Date`, `Math.random`, `waitUtils.sleep` | A fake clock: set it, move it, and sleep costs no real time. It moves 1 ms per tool run, so ids built from the time stay unique. `Math.random` repeats |
| `cryptoUtils.randomToken(length[, alphabet])`, `randomBytes(n, encoding)`, `randomUUID()`, `timingSafeEqual(a, b)` | As on the platform: secure randomness (never repeats; use it, not `Math.random`, for ids, codes and tokens) and a constant-time compare. The same input checks: a token is 1 to 1024 characters of base62 or your alphabet of 2 to 256 unique characters; `n` is 1 to 4096 bytes as `hex`, `base64` or `base64url` (unpadded); `randomUUID` is a lowercase version 4 UUID |

Production rules that apply locally: scripts are synchronous with no filesystem, network, `fetch`, timers or `require`; a script time limit (60 seconds by default); requests to private addresses are blocked; a tool, table or secret that the project doesn't declare fails the way it would in a tenant; and script failures get the same categories (`JS_REFERENCE_ERROR` and so on).

**Test files**

Every SDK reads the same format: `tests/**/*.test.yaml` (or `.yml`, `.json`). Each case starts from empty tables, then applies the file's `seed`, `stubs` and `clock`, then its own.

```yaml
cases:
  - name: a customer sees only their own orders
    as: { role: Customer, user: { email: ana@example.test } }   # a role name also works
    seed:
      Orders:
        - { orderId: B2, customerEmail: ben@example.test }
    stubs:
      llm: [{ when: { userContains: refund }, reply: "yes" }]
      agents: { ReturnsAgent: "Hello" }
      http: [{ when: { method: POST, url: "https://carrier.example/*" }, reply: { status: 200, body: { ok: true } } }]
      tools: { SendReceipt: { sent: true } }        # replaces a tool
      sdk: { payments.createInvoice: { id: inv_1 } }
    run: GetOrder
    inputs: { orderId: B2 }
    expect:
      response: { found: false }        # matches the keys you list
      rows: { Orders: { count: 1, contains: [{ orderId: B2 }] } }
      calls: { llm: { count: 0 } }
      changes: { Orders: { inserted: 0 } }
      logs: looked up B2
```

- `as`: a project role, `{role, user}`, `{teams}`, `{anonymous: true}` or `{system: true}`. `teams` lists team names (or a project team's logicalId); the person holds every project role assigned to one of them, as on the platform. `user: { department, title }` puts the person on every project team whose directory rule matches them. With no `as`, the tool runs as the table owner, who sees everything.
- `steps:` runs several tools in turn on the same data; each step takes `run`, `inputs`, `as`, `advance` (`1d`), `seed` and `expect`.
- `expect.error`: text, or `{category, contains}`. Without it, a failed run fails the case.
- Matchers: `{ $contains: text }`, `{ $matches: regex }`, `{ $any: true }`, `{ $absent: true }`, `{ $gte: 1 }`, `{ $lte: 1 }`.
- An unknown key is an error, so a typo can't pass silently.
- `bank`: the fake bank, for tools that use `bank.*` and `payments.*` and apps that use `@autessa/bank`. A case's own `bank` replaces the file's. See **Bank accounts and payments** below.
- `autessa.*` names are checked against the methods scripts have in Autessa (for example `autessa.app.get`, `autessa.connectors.gmail.all`). A script that calls any other name fails locally as it would in Autessa, with the closest real name (`autessa.apps.get isn't available in Autessa scripts. Did you mean autessa.app.get?`), and an `sdk` stub (or `h.sdk(...)`) that names one is refused. `autessa.autessadb.query.*` row calls run against the local tables.

**Bank accounts and payments**

On the platform a bank connection is a normal connector: someone connects a bank on the Connectors tab, and it is used by its owner, the people and teams it is shared with, the apps it is shared with (`connector.shareWithApp`), or everyone when it is shared with the whole company. A test's `bank` stands in for that, so no Plaid or bank is needed:

```yaml
bank:
  connections:
    - connectorId: cn_ops               # a sqid or a number, passed back as it is
      institutionName: First Platypus Bank
      status: HEALTHY                   # or NEEDS_RECONNECT
      owner: owner                      # who connected it: a user id or email. Default: owner, the person a run acts as without `as`
      sharedWith: { users: [user-finance], teams: [Accounting], apps: [Books], company: false }
      accounts:
        - { accountId: ba_chk, mask: "0000", name: Checking, type: depository, subtype: checking, currentCents: 125000, availableCents: 120000, routingNumber: "011401533", accountNumber: "1111222233330000", owner: { legalName: Acme LLC } }
      transactions:
        - { transactionId: t1, accountId: ba_chk, amountCents: 1250, date: 2026-01-02, name: Coffee }
  paymentsProvider: NACHA              # default; MOOV or DWOLLA give PENDING, NONE gives TRANSFER_NOT_ENABLED
  app: Books                           # the app a visitor arrives through. Default: the project's only app
```

- Who a call acts as comes from the run's `as`, as on the platform. A person (the default owner, or `as: { user: { id } }`, a role or teams) uses the connections they own or that are shared with them, their team or the company. An app visitor (`appUserEmail`) or an anonymous visitor uses the ones shared with the app or the company. A `system` run uses only the ones shared with the company.
- A connection the caller may not use answers `CONNECTOR_NOT_FOUND`, the same as one that doesn't exist.
- `connector.listConnectors()` lists the bank connections the run may use (`connectorType: PLAID_BANK`), unless a stub answers it. The fake holds only bank connections, so stub it to list others.
- Answers are the platform's JSON text: `{"success":true,"data":...}`, or `{"success":false,"code":"CONNECTOR_NOT_FOUND","error":"...","retryable":false}`. Accounts carry only their last 4 digits, except `bank.authNumbers`.
- `transactionsSync` pages through `transactions` in order with its cursor. A cursor it didn't issue answers `CURSOR_RESET`.
- Transfers are idempotent on `idempotencyKey`. With NACHA, `debit` and `credit` wait as `PENDING_FILE` until `payments.nachaFile` moves them to `IN_FILE`. A debit larger than the account's `availableCents` is `DECLINED` with `NSF`. The file's content is a local stand-in with the right totals, not a bank-valid ACH file. Anyone who may use a connection sees its transfers.
- An app's calls to `/autessa_poweruser/connectors/bank/*` (including `list`) and `/autessa_poweruser/payments/transfers/*` act as the app call's `as`, under the same rule, and take the sqid or the number.
- A fixture with `grants` is refused: bank connections have no grants. Share the connection instead.
- In code, use `h.bank({...})`. In `autessa-cdk dev`, put `bank` in `autessa.dev.yaml`.

**Tests in code**

```ts
import { createHarness } from '@autessa/cdk';

const h = await createHarness();          // builds the project in this folder
h.table('Orders').seed({ orderId: 'A1', total: 20 });
h.llm('yes', { userContains: 'refund' }); // also agent, http, tool, sdk, stub
h.clock.set('2026-03-01T12:00:00Z');

const r = h.run('GetOrder', { orderId: 'A1' }, { as: 'SupportStaff' });
expect(r.json.found).toBe(true);          // also ok, response, error, errorCategory, logs, calls, changes

h.table('Orders').rows({ orderId: 'A1' });
h.calls('llm');
h.changes();                              // since the last h.snapshot()
```

A stub's reply can be a function of the request. `h.run` is synchronous.

**Before you deploy**

`npx autessa-cdk test --before-deploy` builds the project, then checks offline for: bad `{{ref:...}}` and `{{secret:...}}`, tables, tools and secrets the project doesn't declare, a `SecretRef` missing from `.env.test` (a note when there is no `.env.test`), scripts that don't parse or use what the sandbox lacks, `tools.invoke` (the helper is `tools.invokeById`), `autessa.*` calls to a name scripts don't have (with the closest real name), `seedData` (a deploy refuses it), indexes that name a missing column, resources (500) and tools (200 unless the stage sets `limits: { maxTools: N }`), missing required variables, and permissions, apps, app keys or verify-before-use gates that name something that isn't there. It exits with code 7 on a problem.

`deploy` runs the same checks first and stops before anything is sent. If Autessa has raised your company's tool limit, say so on the stage with `limits: { maxTools: N }`, and the checks use it. The server still enforces the real limit on every preview. `--skip-checks` turns the checks off, for when you know a finding doesn't apply.

**Apps**

`autessa-cdk dev` builds each app and serves it from port 5400 upward against the fake, so an app's tool, table and agent calls run locally. Each app gets a small bar for picking who you are signed in as, and for resetting the data. The bar only exists in `autessa-cdk dev`.

Sample data comes from `autessa.dev.yaml`:

```yaml
seed:
  Orders:
    - { orderId: A1, customerEmail: ana@example.test }
run:                    # tools to run after seeding
  - { tool: LoadStarterData }
actors:                 # who the picker offers. Default: the owner, each role and a member of each project team
  - { id: ana, label: Ana, group: Customers, as: { role: Customer, user: { email: ana@example.test } } }
```

If an app's source has no `src/autessa` library, `autessa-cdk dev` writes the platform's app kit there, the same files Autessa writes when it publishes (`services/tool.ts`, `components/` and the rest), so an app that imports them builds and runs locally with nothing hand-made. It is never uploaded, and a later run refreshes it. A library you put there yourself is left alone. Sign-in is the one local difference: you are whoever the bar says. Calls to the platform's admin client answer `{}`, unless a seed stubs them with `h.sdk(...)`. A dev seed can also be `autessa.dev.ts`, a function that gets the local runner and can run real tools: `export default (h) => ({ actors: [...] })`.

**What local testing can't prove**

Passing locally doesn't prove a tool works in a tenant. Run it there before you rely on it.

- **Engine.** Here scripts run in a locked-down local sandbox: the language is modern JavaScript, but it is not the runtime a tenant uses. Error wording can differ, and so can what `console.log` prints for an object.
- **Performance.** Nothing here measures speed, cold starts, real timeouts or platform rate limits. The time limit is a local default, not your tenant's.
- **Models and agents.** Stubs return what you wrote. No model runs, so prompts, tool choice, the firewall and voice are untested.
- **Outside services.** HTTP, SMS, email, connectors and payments are stubbed, so a stub proves your code handles that reply, not that the service sends it. Secret allowed-hosts aren't modeled: locally a secret goes to any https host.
- **Database.** Filters, sorting and paging follow AutessaDB's rules on an in-memory list. There's no real SQL, so joins, aggregates, vector and semantic search, computed columns and file storage aren't run (stub those tools). Tables and writes aren't concurrent, and paging cursors are simple offsets.
- **Permissions.** Row security and column rules are checked from your project's roles, including the roles a run's `teams` (or a `user` department or title that matches a team's directory rule) hold through team assignments. Grants, API key scopes, app sign-in, and anything set in the tenant outside the project aren't enforced, and a tenant's existing data and limits aren't known.
- **Schedules and webhooks.** Scheduled events don't fire on their own; run their tools from a test. Agent and manager triggers don't run. Tool triggers run right after the tool that wrote the row, not on a queue.
- **`autessa.*` methods.** Apart from table calls and `user.role`, these need a stub, and a misspelled method isn't caught.
- **Helpers.** `queues`, `vault`, `computePlan` and `telehealth` throw unless stubbed.
- **Bank accounts.** The fake bank follows the platform's connector sharing, but not its billing, rate limits, webhooks, rails, real NACHA files, or the link flow (so not `ALREADY_CONNECTED`, which refuses connecting an account someone in the company already connected). Try a real connection in a tenant.
- **`--before-deploy`** never contacts a tenant, so it can't see drift, existing resources, or anything `diff` shows. Run `diff` too.

## Commands

| Command | What it does |
|---|---|
| `build` | Writes `.autessa/manifest.json` and `.autessa/files/` (add `.autessa/` to `.gitignore`) |
| `diff --stage X` | Shows what a deploy would create, update and delete. Permission changes that give anyone more access are marked **WIDENS ACCESS**; changes that cost money are marked **WILL PURCHASE**; taking over an existing resource is marked **ADOPT**, and dropping columns **DELETES DATA** |
| `deploy --stage X [--prune] [--allow-widen] [--allow-purchase] [--adopt] [--allow-destructive]` | Previews, then applies the project and waits for it to finish. It refuses (exit code 3) when a change widens access, unless `--allow-widen` (`allowWiden: true` in code), (exit code 4) when a change costs money, unless `--allow-purchase` (`allowPurchase: true`), (exit code 5) when a change takes over a resource already in the tenant, unless `--adopt` (`adopt: true`), and (exit code 6) when a change deletes columns and their data, unless `--allow-destructive` (`allowDestructive: true`). Resources are matched on `logicalId`, so running it again is safe. Removed resources are deleted only with `--prune`. It never asks first; `--yes` is accepted so the same command works with the Python CDK. After it succeeds it names the agents to publish again (`agentsToRepublish` in code and in `--json`): see [Published agents keep their tools](#published-agents-keep-their-tools) |
| `rollback --stage X [--to <id>]` | Goes back to the previous deployment, or to the one you name |
| `remove --stage X [--confirm <project>]` | Removes the whole project from the stage's tenant. Previews every step first (tables are deleted with all their rows: **DELETES DATA**; what the project adopted or shares is released, not deleted), then asks for the project's name, or takes `--confirm` in a pipeline. The removal sends the preview's fingerprint, so a removal that would now do anything else is refused. `--revoke-deploy-keys` also revokes the company's deploy keys made only for this project. Needs "Deploy" |
| `deployments --stage X` | Lists recent deployments |
| `test [--stage X] [--only text]` | Runs `tests/*.test.yaml` against a local fake Autessa: no account, no network. See [Test locally](#test-locally) |
| `test --before-deploy [--stage X]` | Builds, then checks offline for what a deploy would refuse. `deploy` runs this first (`--skip-checks` turns it off) |
| `dev [--stage X] [--port n] [--apps a,b] [--stub]` | Serves the project's apps locally against the fake, with sample data. Agents run on Autessa's models when a key is set |
| `chat <AgentLogicalId> [--stub] [--as-user email] [--message text]` | Talks to an agent here: Autessa answers as it would the deployed agent, the project's tools run locally. `--stage <name>` chats with it in that stage's tenant instead, with the stage's deploy key. See [Agents in code](#agents-in-code) |
| `init agent <name> [--dir folder]` | Writes a new agent project. Never overwrites a file |
| `pull --stage X [--resources a,b]` | Exports a tenant into `autessa.yaml` plus tool sources and app files. `--resources` takes logicalIds or kinds (`tables`, `tools`, ...), and what they depend on comes too. An agent's firewall config comes back as `firewall` on the agent, and the company's external agents and Company Firewall Settings under `externalAgents` and `companyFirewallSettings`, so the file deploys back unchanged. |
| `adopt-app <app> --stage X [--dir folder] [--tenant id]` | Brings an app built in the web app under a repo: writes a project with the app, what it uses, a README and a GitHub deploy workflow, then checks it offline. `<app>` is the app's name or id. Only reads from the tenant, and never overwrites a file. See [Bring an existing app under a repo](#bring-an-existing-app-under-a-repo) |

Exit codes (the same in the Python and Java CDKs and the deploy action):

| Code | Meaning |
|---|---|
| 0 | OK |
| 1 | Error: a request failed, or a deployment ended FAILED |
| 2 | Usage: bad flags, arguments or project files |
| 3 | Refused: a change widens access (`deploy` without `--allow-widen`, or `diff --fail-on-widen`) |
| 4 | Refused: a change costs money (`deploy` without `--allow-purchase`) |
| 5 | Refused: a change takes over an existing resource (`deploy` without `--adopt`) |
| 6 | Refused: a change deletes data (`deploy` without `--allow-destructive`) |
| 7 | Refused: the offline checks found a problem (`test --before-deploy`, or `deploy`) |

When several refusals apply, the lowest code wins.

Common flags:
- `--fanout <group>` runs the command against every tenant in a fanout group; add `--tenant <id>` for just one of them.
- `--json` prints machine-readable output.
- `--fail-on-widen` (`failOnWiden: true` in code) makes `diff` exit with code 3 when access would widen, which is useful in CI.
- `--skip-build` skips app builds.
- `-C <dir>` runs against another project folder.

## Project layout

```
autessa.config.ts   or autessa.yaml    the resources
autessa.stages.yaml                     target tenants, deploy key env vars, variables
tools/*.as  types/*.as                  AutessaScript sources
apps/<name>/                            React apps
.autessa/                               build output (ignored by git)
```

## Constructs

Every construct takes `(project, logicalId, props)`. The `logicalId` must be unique within the project. Renaming one means deleting the old resource and creating a new one.

| Construct | Key props |
|---|---|
| `AnalyticsTable` | `columns` (name, type, nullable, masked, comment, pii, unit, synonyms, sourceName; `precision`/`scale`, `fields`, `elementType`, `valueType`, `sourceFormat` by type), `partitionBy`, `sortBy`, `sqlName`, `rowLevelSecurity` |
| `Table` | `columns` (name, type, nullable, default (a plain value, or the platform's typed value such as `{ columnType, variableValue }`), indexed, masked, sensitive, options, comment), `indexes`, `rowLevelSecurity`, `knowledgeBase`, `vectorize`, `seedData`, `tags`, `appendOnly` |
| `Type` | `source: 'types/x.as'` (hashed and uploaded like a tool's source) or inline `script`, `name`, `description`. Kept in the company's script library under its name |
| `Tool` | `source: 'tools/x.as'`, `inputSchema` (its properties become the tool's arguments: `description`, and `required` for the ones the agent must pass), `outputSchema`, `secrets`, `connectors` (`ExternalConnector`s, or their logicalIds), `authGate`, `disclosure` and `toolCallChecks` (see [The firewall](#the-firewall) and [Primitives](#saved-payments-caller-checks-and-app-keys)) |
| `Agent` | `instructions`, `model` (`small`, `large` or a catalog slug), `tools` (each a `Tool` or `{ tool, permission }`), `firewall` (its firewall config, see [The firewall](#the-firewall)), `memory`, `greeting`, `voice`, `maxIterations`; `name`; `agent` (any other settings, and it wins over the shorthand), `table`, `mcpServer` |
| `Manager` | `agents` (at least one), `name`, `instructions`, `manager` (any other settings). The name and agents are written into the manager itself, where the deploy reads them |
| `ExternalConnector` | `connectorType` (`GMAIL`, `SLACK`, `HUBSPOT`...), `connectorName`. Links to the company's existing connection of that type (and name); a deploy never creates one or touches its sign-in |
| `Trigger` | `table`, `type` (`ROW_INSERTED`, `ROW_UPDATED`, `ROW_DELETED`) or a full `condition`, `action: { tool } or { agent } or { manager } or { updateDb }`. `action.config` is the rest of the action, for example `{ toolExecutionRequest: { variables } }`. Deployed with its table, under an id derived from its logicalId |
| `ScheduledEvent`, `Webhook` | `target`, `config` |
| `McpServer` | `url`, `authType`, `authSecret` |
| `App` | `dir`, `description`, `entry`, `outDir`, `publish` (`false` only pushes the files), `deleteMissingFiles` (`false` keeps files no longer in the folder), `customDomain`, `auth` (see [App settings](#app-settings-and-role-permissions)). The folder's source is pushed and published like `autessa app push`, and Autessa builds it on publish (`node_modules`, `dist` and `src/autessa` stay out). For a plain static site, set `outDir`: the app is built here with `npm run build` and that folder is uploaded as it is. Leave `customDomain` or `auth` out to keep the app's settings in Autessa as they are. `grants` sets what its visitors may reach (see [App grants](#app-grants)); `capabilities` declares what its code does for its users (see [App capabilities](#app-capabilities)); `tools`, `agents` and `tables` only order the deploy |
| `PhoneNumber` | An existing `number` (E.164, `+12065550100`) or a `requirement { country, areaCode, capabilities }`; `routing: { agent } or { externalAgent: { url, mode, authSecret or authSecretName, voice, greeting, firewallId, redactAfterCall } }` (`firewallId`: the `ExternalAgent` whose firewall config checks the calls); `voice`, `greeting`. Deploy binds a matching company number. It buys one only when the stage sets `allowPhonePurchase: true` and deploy runs with `--allow-purchase`, and it never releases a number |
| `ExternalAgent` | `name`, `firewall`. An agent that runs in your own app; `{{ref:<logicalId>}}` gives its `firewallId`. See [External agents](#external-agents) |
| `CompanyFirewallSettings` | `wordOfTheDay`, `methods`, `passphrase`, `verifiedForMinutes`, `maxAttempts`, `lockoutMinutes`, `lockoutEnds`. One per project. See [Company Firewall Settings](#company-firewall-settings) |
| `Role`, `Grant`, `ApiKeyScope` | Permissions. A role's `permissions` are `<table>_READ` or `<table>_WRITE` strings (see [below](#app-settings-and-role-permissions)). A grant's level is `VIEW`, `USE`, `EDIT` or `ADMIN` (`READ`, `WRITE`, `PUBLISH` for tables and apps), or `REVEAL` on a `SecretRef` (see [Grants on every kind](#grants-on-every-kind)); its principal is a company role, a project `Team` (`{ team }`), a company team by name (`{ group }`), a member email, or `{ company: true }`. A table's `rowLevelSecurity` names the roles it applies to; a policy's `columnRules` hide, mask or make read-only columns of the table, and its `writePredicate` holds writes to a filter of their own (`writeCheck: CUSTOM`, with `WRITE` or `DELETE`). An `ApiKeyScope` names an existing client key by `name` |
| `Team` | `name` (unique in the project: roles and grants name the team by it), `description`, `managedBy` (a project `Team` or its logicalId, whose members also run this team; it may be the team itself), `leads` (emails of the first leads, used only when the deploy creates the team), `directory` (`{ members, leads }`, each `{ departments, titles }`: people whose directory department or job title matches are on the team or run it). Use it in a role's `assignments` (`{ team }`: everyone on the team holds the role) or as a grant's `principal`. A deploy creates it, renames it, sets who manages it and keeps its directory rule; it never adds or removes members or leads by hand. See [Teams](#teams) |
| `AppKey` | `secretName`, `allowedHosts`, `boundTools`, `scopes`, `rateLimitPerMinute`, `rateLimitPerDay`, `rotation`. See [below](#saved-payments-caller-checks-and-app-keys) |
| `SecretRef` | `name` (and `description`) only. Deploy checks the secret exists in the tenant; it never creates one or reads a value. Secret values never go in code |
| `project.variable(name)` | A value that differs per stage. Use it inside any string, for example `` `Hi ${greeting}` `` |

## Deploy keys

A company admin creates a key per tenant in Settings → Deploy keys, or from the terminal with the [Autessa CLI](https://docs.autessa.com/docs/cli). In Settings the permissions are "Preview changes" (`DEPLOY_DIFF`, for `diff`), "Deploy" (`DEPLOY_APPLY`), "Download" (`DEPLOY_PULL`), "Roll back" (`DEPLOY_ROLLBACK`), "Run agents locally" (`MODEL_TURN`) and "Chat with agents from your machine" (`HARNESS_CHAT`); the CLI takes the names in brackets. Give pull-request jobs a key with "Preview changes" only, and keep "Deploy" keys for the job that deploys.

```bash
autessa deploy-keys create --name "CI main" --scopes DEPLOY_DIFF,DEPLOY_APPLY --stageName production
autessa deploy-keys list
autessa deploy-keys rotate --keyId <keyId>
autessa deploy-keys revoke --keyId <keyId>
```

`create` and `rotate` print the secret once, so save it straight into your CI's secret store. Scripts, agents and apps can't run these commands.

## The firewall

The AI Application Firewall checks what an agent hears, does and says. Each agent has its own firewall config, and in the CDK it is on the agent:

```ts
const lookup = new Tool(project, 'LookupOrder', {
  source: 'tools/lookup-order.as',
  disclosure: { returnsSensitiveData: 'YES' },
  toolCallChecks: { promptInjectionInResults: 'BLOCK', secretsInToolCalls: 'REDACT' },
});
const refund = new Tool(project, 'Refund', {
  source: 'tools/refund.as',
  authGate: { methods: ['AUTHENTICATOR_CODE'], verifiedForMinutes: 10 },
});

new Agent(project, 'SupportAgent', {
  instructions: 'Help with orders.',
  tools: [lookup, { tool: refund, permission: 'WAIT_FOR_APPROVAL' }],
  firewall: {
    userInputs: { promptInjection: 'BLOCK' },
    data: { sensitiveRecordLimits: [{ toolId: lookup, max: 20, scope: 'PERSON', window: 'DAY', action: 'VERIFY_FIRST' }] },
    verification: { skipMethods: ['WORD_OF_THE_DAY'] },
  },
});
```

| Where | What it has |
|---|---|
| `firewall` on an `Agent` | Its whole config: `status`, `ifACheckCantRun`, `blockedResponseText`, `userInputs`, `tools` (MCP tools it gets straight from a server), `data`, `destinations`, `aiJudge`, `verification`. Your editor lists the choices and defaults of each. `{}` is a firewall with every default: it only records |
| `permission` in an agent's `tools` | What this agent may do with the tool: `ALLOWED` (the default), `VERIFY_FIRST`, `WAIT_FOR_APPROVAL` or `BLOCKED`. It counts even when the firewall is off |
| `authGate`, `disclosure`, `toolCallChecks` on a `Tool` | Verify before use, whether it returns sensitive data, and the checks on its calls and results, for every agent that uses the tool. A gate you write is `ON` unless you set `status` |
| `ExternalAgent` | An agent that runs in your own app, with its config |
| `CompanyFirewallSettings` | How people verify, for every agent of the company |

- **References.** `toolId` and `mcpServerId` take a `Tool` or `McpServer` of the project, or its logicalId. They are for Autessa agents: an external agent names a tool by `tool`, as the app calls it, also in `sensitiveRecordLimits`, and a server by `mcpServer`. A passphrase is the name of one in the company: the phrase itself never goes in a project.
- **Where data may go.** `destinations.websites` and `destinations.email` each have `allow` (`ANY`, `ONLY_LISTED` or `ALL_EXCEPT_LISTED`), a `list`, and `ifNotAllowed`: what happens with a call that sends data anywhere else. In the list, a website is a name such as `example.com`, which covers its subdomains. For email it is one address, such as `ana@example.com`, or `*@example.com` for everyone at that domain and its subdomains.
- **Verifying.** How people verify is set for the whole company, in [Company Firewall Settings](#company-firewall-settings). An agent only says which of the company's ways don't fit it, such as the word of the day for one that talks to customers: `verification: { skipMethods: ['WORD_OF_THE_DAY'] }`.
- **The code says everything.** A setting you take out of `firewall` goes back to its default. Leave `firewall` out and the project doesn't manage it: what is set in the tenant stays. Take it out of a project that had it, and the config is deleted, so nothing is checked for that agent; `diff` warns about it. The same goes for a permission and for each of a tool's three settings.
- **It counts at once.** Unlike the rest of an agent or tool, these settings apply as soon as the deploy has saved them, and going back to an earlier version of the agent doesn't undo them. `autessa-cdk rollback` deploys the earlier project again, so it does bring back that project's settings.
- **Changed by hand.** `diff` shows a config that was changed in the tenant since the last deploy, and the deploy puts the project's version back. `pull` brings the tenant's version into the project.
- **Checked first.** `build` refuses a setting or value that Autessa doesn't have. The deploy preview checks the rest, before anything changes, and warns about settings that may not do what you meant. After a deploy the CLI prints the warnings that need the deployed agent, such as nobody being able to verify.
- **A passphrase that isn't there.** The deploy goes on with a warning, and nobody can verify with it until the company adds one with that name.
- **Listings.** `publish` carries an agent's config and its tools' settings. External agents and Company Firewall Settings aren't part of a listing. After an install, the config belongs to the installer: an update doesn't change it.

### External agents

```ts
const voiceBot = new ExternalAgent(project, 'VoiceBot', {
  name: 'Voice bot',
  firewall: { userInputs: { promptInjection: 'BLOCK' }, agentResponseChecks: { secrets: 'REDACT' } },
});
new PhoneNumber(project, 'MainLine', {
  number: '+12065550100',
  routing: { externalAgent: { url: 'wss://agent.example.com/ws', mode: 'AUDIO', firewallId: voiceBot } },
});
```

Autessa makes the `firewallId` the first time you deploy, and the CLI prints it. It stays the same after that, also when you change `name`. A new logicalId is a new external agent. Write `{{ref:VoiceBot}}` in a tool or an app's files to get it there. Your own app needs it as `AUTESSA_FIREWALL_ID`.

Take the external agent out of the project and it stays, until you deploy with prune. Then it is deleted: its `firewallId` stops working, so checks that your app sends are refused, and calls to phone numbers connected to it come through unchecked. If the company already has an external agent with this name, the deploy needs `--adopt` and keeps its `firewallId`.

An external agent can't use `WAIT_FOR_APPROVAL`: approving needs a company admin who signs in to Autessa.

### Company Firewall Settings

```ts
new CompanyFirewallSettings(project, 'Security', {
  wordOfTheDay: { status: 'ON', timeZone: 'America/New_York', visibleTo: ['Developer'], duressWord: { status: 'ON', alsoAlert: ['{{securityEmail}}'] } },
  methods: ['AUTHENTICATOR_CODE', 'PASSPHRASE', 'WORD_OF_THE_DAY'],
  passphrase: 'Support team',
  verifiedForMinutes: 30,
});
```

They are for the whole company, so only a company admin can deploy them, and a project has them once. If the company already set some, the deploy needs `--adopt`. Taken out of the project, a deploy with prune puts them back to their defaults, unless the company had them first. `methods` are the ways to verify, in order: each person is asked for the first one that works for them. With `PASSPHRASE` in it, `passphrase` is the name of the passphrase to ask for. Add the phrase itself in Autessa or with an API key, never here. An empty `methods` means nobody can verify, so whatever asks for it doesn't run. `lockoutEnds` says when a person who gave too many wrong answers can try again: `AFTER_TIME` (the default) after `lockoutMinutes`, or `ADMIN_UNLOCKS` once an admin unlocks them. With `ADMIN_UNLOCKS`, someone who gives wrong answers in another person's name locks that person out until then.

## Saved payments, caller checks and app keys

**Saved payment methods.** Four small tools, one per job. Required settings become arguments. `inputs` adds optional ones, and `fixed` gives a setting one value that callers can't change:

```ts
saveMethodLinkTool(project, 'SaveCard', { inputs: ['customerEmail', 'terms'], fixed: { connectorId } });
listMethodsTool(project, 'ListCards', { fixed: { connectorId } });
revokeMethodTool(project, 'RemoveCard', { fixed: { connectorId } });
chargeSavedMethodTool(project, 'ChargeBill', { fixed: { connectorId }, inputs: ['description'] });
```

The customer sets their own maximum on the hosted page. `idempotencyKey` is one per bill, so calling again can't charge twice.

**Check a caller against your own records.** A tool with an `APP_RECORD` gate runs only after the caller keys in what you ask for. Your verifier tool gets it as private arguments and answers `{ verified, subject }`. `subject` always fills `subjectArg`, so the agent can't open anyone else's record, and the digits stay out of transcripts and tool history:

```ts
const verifyCaller = new Tool(project, 'VerifyCaller', { source: 'tools/verify-caller.as' });
new Tool(project, 'GetBalance', {
  source: 'tools/get-balance.as',
  authGate: {
    methods: ['APP_RECORD'],
    verifierTool: verifyCaller,
    verifyFields: [{ name: 'pin', prompt: 'Key in your six digit PIN.', minDigits: 6, maxDigits: 6 }],
    subjectArg: 'accountRef',
    verifiedForMinutes: 15,
  },
});
```

**App keys.** A deploy makes a scoped key, as the admin deploying, and seals it in a Secret. Nobody sees the value, and it shows as `WIDENS` in the diff. Tools read it with `secrets.ref('portal-site-key')`, or `{{secret:<logicalId>}}` in settings. Change `rotation` to make a new key. The deploy key's owner must be a company admin:

```ts
new AppKey(project, 'SiteKey', {
  secretName: 'portal-site-key',
  allowedHosts: ['api.autessa.com'],
  boundTools: [getLogo],
  scopes: [{ ref: assets, operations: ['READ'] }],
  rateLimitPerMinute: 600,
});
```

## Settings that differ by tenant

`project.variable()` covers strings in resources. For anything else, export a function instead of a Project. It runs once per target and gets the stage:

```ts
export default function supportDesk({ stage, variables }: ProjectContext): Project {
  const project = new Project({ name: 'support-desk' });
  if (variables?.['ticketing'] === true) addTicketing(project);
  return project;
}
```

`{ stage, tenant, variables }` come from `autessa.stages.yaml`. A plain `build` passes `{}`, or the stage with `--stage`.

## Stages and fanout

```yaml
stages:
  - name: prod
    tenant: <tenant id>
    deployKeyEnv: AUTESSA_DEPLOY_KEY_PROD
    variables: { greeting: "Hello" }
    permissions: { drift: report }      # report (default) or reset
    allowPhonePurchase: false           # true lets deploy buy a number (still needs --allow-purchase)
fanout:
  - name: customers
    tenants: [<tenant id>, <tenant id>]
    deployKeyEnv: AUTESSA_DEPLOY_KEY_FANOUT_{TENANT}
```

The deploy key comes from the stage's `deployKeyEnv`. A stage without `deployKeyEnv` reads `AUTESSA_DEPLOY_KEY`; a stage with one never falls back to it, and says so when its own variable is not set. Each tenant of a fanout group needs its own key, in the variable its `deployKeyEnv` names (default `AUTESSA_DEPLOY_KEY_<TENANT>`, the tenant id in capitals with `-` as `_`). A fanout command refuses, before it sends anything, when a tenant's variable is not set: it never falls back to `AUTESSA_DEPLOY_KEY` or a `deployKey` option for a group, only when `--tenant` picks one tenant. Autessa doesn't tell the CDK which tenant a key belongs to: the key alone decides which tenant a command reads or changes. So before it sends anything for a stage, the CDK also refuses a `tenant` that is still a placeholder (`<tenant id>`, or an id with a word such as `your`, `tenant`, `company` or `example` in it, like `YOUR_DEV_COMPANY_ID`) and a key that is also the key in another tenant's variable in `autessa.stages.yaml` (the same key id). It can't tell whether two different keys were swapped, so keep each tenant's key in its own variable. Deploy keys look like `autessa_deploy:<id>:<secret>` and are sent as they are. A fanout deploy stops at the first tenant that fails.

`diff` and `deploy` send the manifest inline (above 4 MB it is uploaded as `manifest.json` and sent as `manifestHash`, `sha256:<hex>`), the stage's `variables`, `permissionDrift` (`REPORT` or `RESET`) and `allowPhonePurchase`. Variables are written as `{{name}}` placeholders and the server fills them in per stage; older `{{var.name}}` and `${var.name}` forms are rewritten to `{{name}}` by `build`. `build` writes Manifest v2 as the deploy API takes it (the schema is at `GET /clients/deploy/schema`): resources, top-level `apps`, `permissions`, `variables` and content-hashed `files`. Anything it leaves out is listed as a warning.

## App settings and role permissions

An app's `entry`, `customDomain` and `auth` show up in `diff` as ordinary changes, are undone by `rollback` and come back from `pull`. Anything that widens access is flagged.

```ts
new App(project, 'Portal', {
  dir: 'apps/portal',
  entry: 'home.html',
  customDomain: 'orders.example.com',
  auth: { mode: 'CUSTOM_AUTH', publicSlug: 'orders', authTableName: 'Customers', enabledProviders: ['PASSWORD', 'GOOGLE'], sessionDurationHours: 12 },
});
```

- `auth.mode` is `COMPANY_MEMBERS`, `PUBLIC`, `CUSTOM_AUTH` or `TOKEN`. Every mode but `COMPANY_MEMBERS` needs `publicSlug`. A `customDomain` needs a mode other than `COMPANY_MEMBERS`.
- `entry` is one of the app's files. It ships as `index.html`, because apps are served from there.
- Leave `auth` or `customDomain` out and the app's settings stay as they are. If an earlier deploy set them, Autessa undoes only what the project set; a domain added by hand is never removed.
- `AUTH_CODE` is refused: the access code would be in the project. Turn it on in the app's settings and leave `auth` out of the app.

### Teams

A `Team` is an Autessa team the project owns. Give it roles and grants, and let its managers decide who is on it:

```ts
const leads = new Team(project, 'tm_leads', { name: 'Support: Leads', managedBy: 'tm_leads' });
const agents = new Team(project, 'tm_agents', { name: 'Support: Agents', managedBy: leads });
new Role(project, 'r_agent', { name: 'Support agent', assignments: [{ team: agents }], permissions: ['Tickets_WRITE'] });
new Grant(project, 'g_desk', { principal: { team: agents }, resource: desk, level: 'VIEW' });
```

- Everyone on `Support: Agents` holds `r_agent` and can view the `desk` app. The leads add and remove agents, and each other (the team manages itself).
- A deploy creates a team, renames it, sets who manages it and keeps its directory rule; it never adds or removes members or leads by hand. Members and leads changed in the app or on the Teams page survive every deploy.
- `leads` lists company members' emails (use variables, so emails stay out of code) who become the first leads when the deploy creates the team. Later deploys never change leads: the team's leads run that in the app. `managedBy` names a project team whose members also run this one.
- `directory` puts people on the team (`members`) or makes them its leads (`leads`) by the department or job title their own organization's directory reported at their latest sign-in. A side matches when the department is in its `departments` OR the title is in its `titles` (exact, ignoring case and surrounding spaces). People leave when they stop matching; nobody removes them by hand. Each side is optional, but the rule must name at least one value.

```ts
new Team(project, 'tm_ops', {
  name: 'Operations',
  leads: ['{{opsLeadEmail}}'],
  directory: { members: { departments: ['Operations'], titles: ['Dispatcher'] }, leads: { titles: ['Operations Manager'] } },
});
```

- The build refuses two teams with the same name, a `managedBy` that isn't a team in the project, a lead that isn't an email address, a directory rule or side that names no department or title, and a team nobody would run: give it `leads`, `managedBy`, or a directory rule with a `leads` side.
- In local tests, `as: { teams: ['Support: Agents'] }` runs as someone on that team, holding the roles assigned to it. `as: { user: { department: 'Operations' } }` (or `title`) runs as someone whose directory profile says so: they are on every project team whose rule matches them, holding its roles, and a team whose `leads` side matches lists them in the identity's `leadOf`.

### App capabilities

An app's `capabilities` declare what its code does for the people using it:

```ts
new App(project, 'Desk', { dir: 'apps/desk', capabilities: ['TEAM_MEMBERS', 'SHARING'] });
```

- The capabilities are `PERSONAL_CONNECTIONS` (connect the person's own accounts; needs no approval), `CONNECTORS` (manage connectors), `CONTENT` (build and publish tools and agents), `AUTOMATIONS` (set up automations), `SHARING` (share or transfer ownership), `MEMBERS` (invite or remove company members), `TEAM_MEMBERS` (add or remove team members), `CREDENTIALS` (manage API keys and Secrets), `APPS` (build and publish apps) and `PHONE` (manage phone numbers).
- A deploy declares them, as the app's settings do. A company Admin still approves each one there; a deploy never does. Dropping one withdraws the declaration the project made. Leave `capabilities` out to keep the app's declarations as they are.
- The build refuses an unknown capability and one listed twice.

### Grants on every kind

A grant may name a table, tool, agent, manager, MCP server, webhook or app, and also a `Type`, `SecretRef`, `AppKey`, `PhoneNumber` or `WorkQueue`. Each grant is applied after its resource, and the project team it names, exist.

```ts
new Grant(project, 'g_intake', { principal: { team: agents }, resource: intake, level: 'USE' });
new Grant(project, 'g_vendor', { principal: { team: leads }, resource: vendorKey, level: 'REVEAL' });
```

- A grant on a `SecretRef` is for use: `VIEW` or `USE` give Use. `REVEAL` also lets people see the value, and only on a secret marked revealable: the deploy preview refuses `REVEAL` on a sealed secret, whose value nobody can ever see. The build refuses `EDIT` and `ADMIN`: manage a secret in Autessa.
- An `AppKey` is use-only: give `USE`. Nobody can view, rotate or widen a key through a grant, so the build refuses `EDIT`, `ADMIN` and `REVEAL`.
- `REVEAL` is only for a `SecretRef`; the build refuses it on every other kind.
- A work queue a deploy creates is private: only the person deploying, company admins and whoever the project's grants share it with can reach it. Each item runs as the person who added it, so grant `USE` on the queue to whoever runs the tools that add its work (and `USE` on those tools).
- Content, upgrade steps, live counts, change logs, bucket feeds, checks, upload tables, notify targets, metrics, alarms, external agents and Company Firewall Settings have no sharing, so the build refuses a grant on one.
- Up to 0.4.0 the build refused every grant on a work queue. `WORK_QUEUE_GRANT_REFUSAL` is kept for code that names it, but it is deprecated and no longer used.

### App grants

A hosted app's grants are the tools, agents, managers and tables its visitors may reach. Declare them, and every deploy applies them, so new code and its grants ship together:

```ts
new App(project, 'Portal', {
  dir: 'apps/portal',
  auth: { mode: 'PUBLIC', publicSlug: 'bills' },
  grants: { tools: [payBill, lookupBill], agents: [helper], tables: [{ table: bills, operations: ['READ'] }] },
});
```

- `diff` shows a `grants of app Portal: <before> -> <after>` line, marked **WIDENS ACCESS** when it adds anything (not when it only removes).
- Leave `grants` out and the deploy leaves the app's grants as they are.
- A `COMPANY_MEMBERS` app acts as each viewer, so it takes no grants; `build` and the offline checks refuse them, and any name that isn't a tool, agent, manager or table in the project.
- Table operations are `READ`, `WRITE` and `DELETE`.

A role's `permissions` are shorthand for table policies: `<table>_READ` (every row, read-only) or `<table>_WRITE` (every row, writable). `<table>` is a table in the project (case, dashes and underscores don't matter), or `TABLE` for all of them. `build` refuses anything else. A policy written out for the same table wins, and `pull` returns these as `tablePolicies`. Use a table's `rowLevelSecurity` for finer access.

## Existing resources and dropped columns

The first deploy to a tenant may find a table, tool, agent or app already there under a project name. `diff` marks it **ADOPT**, and `deploy` stops until you pass `--adopt`: the project's version then replaces it, and the stage owns it from then on.

`diff` compares each table with what is in the tenant now:

- A column you added is added, an index you turn on or off is applied, and a select option you add is added.
- A column you dropped is marked **DELETES DATA**, and `deploy` stops until you pass `--allow-destructive`. A column the project never declared (added by hand, or on an adopted table) is left alone, and `diff` names it.
- A change Autessa can't make in place, such as a new column type, unmasking a column or word search on an existing column, stops the preview with what to do instead. Masking an existing column is a normal change: its values are sealed in the background.

A resource changed in the tenant since the last deploy shows `edited in the tenant` in `diff`, and the deploy replaces those edits with the project's version.

## Bring an existing app under a repo

An app built in the Autessa web app can be managed from a repo from now on:

```bash
export AUTESSA_DEPLOY_KEY_PROD="<deploy key>"
npx autessa-cdk adopt-app "Customer Portal" --stage prod --tenant <tenant id>
```

It finds the app by its id or exact name. When several apps share the name, it lists them with their ids. Then it
writes a new folder (`./customer-portal`, or `--dir`) with:

- `autessa.yaml`: the app and what it uses (the tables, tools, agents, managers and schedules its `autessa.config.json`
  names, its sign-in tables, and what those depend on), with the logicalIds the tenant already knows. The app's
  `autessa.config.json` names them as `{{ref:...}}`, so the repo can deploy to other stages too.
- the tool sources and the app's files
- `autessa.stages.yaml` with the stage. When the stage is in an `autessa.stages.yaml` in the current folder (or `-C`),
  it is copied from there. Otherwise its key comes from `AUTESSA_DEPLOY_KEY_<STAGE>`.
- `.github/workflows/deploy.yml`: a preview on pull requests and a deploy on push to main, with the deploy action
  pinned to a commit and split keys: pull requests use a "Preview changes" key from the repository secret
  `AUTESSA_PREVIEW_KEY_<STAGE>`; the deploy job names a GitHub environment (`production` for `prod`, else the stage)
  whose secret holds the deploy key, and runs one deploy per stage at a time
- `package.json`, `.gitignore`, and a `README.md` saying how the repo manages the app

Then it runs `test --before-deploy` on the folder and prints the next steps. It changes nothing in the tenant and
creates no GitHub repo; it only writes files. With `--json` it prints the app, the resources by kind, the files
written, the checks and the next steps.

The first deploy takes the app and its resources over by name instead of creating copies. Preview it, check that
every resource is marked ADOPT or unchanged, then deploy with `--adopt`
(`npx autessa-cdk deploy --stage prod --adopt`, or run the workflow by hand with "adopt" checked). Later deploys
don't need it. Before the first deploy, know that:

- it publishes the app's draft, so web-app edits that weren't published go live
- binary files (images, fonts, PDFs) may not survive the export. Add any that are missing first, because a deploy
  removes app files the project doesn't have.
- the app's visitor grants are left as they are
- from then on, edits made in the web app are overwritten by the next deploy

## References in scripts and apps

A tool's source and an app's files can't hold an id you don't know yet. Write `{{ref:<logicalId>}}` there, and the deploy fills in the tenant id once everything exists, so tools can call each other in a circle. In code, `tool.idRef` gives you the token.

```js
// tools/escalate.as
const LOOKUP_TOOL_ID = "{{ref:LookupOrder}}";
```

A reference can name a table, tool, agent, manager, schedule, webhook, MCP server or app in the project. `build` refuses any other name and says which file has it. `diff` still compares the tokens, so a new id somewhere else is not a change to your source.

## Keep tools small

AutessaScript can't import, so a project that shares code (a `lib/` folder of helpers) builds each tool by joining a
header, the library files and the tool's own file. Joined whole, every tool carries every helper: tools grow to
hundreds of KB, each run loads code it never calls, and a change to any helper changes every tool, so every deploy
updates every tool (and every agent that uses them, see [below](#published-agents-keep-their-tools)).

`shakeScript` keeps only the code each tool can reach. Give it the parts in order, mark the header and the tool's own
file as roots, and deploy the script it returns:

```ts
import { readFileSync, writeFileSync } from 'node:fs';
import { shakeScript, type ShakePart } from '@autessa/cdk';

const parts: ShakePart[] = [
  { text: header, root: true },
  ...libs.map((l) => ({ text: readFileSync(`lib/${l}.as`, 'utf8'), root: false, key: `lib/${l}.as` })),
  { text: readFileSync(`tools/${name}.as`, 'utf8'), root: true },
];
const { script } = shakeScript(parts, { name });
writeFileSync(`.build/tools/${name}.as`, script);
// new Tool(project, name, { source: `.build/tools/${name}.as`, ... })
```

It needs the `typescript` package in the project (`npm install --save-dev typescript`), which it uses as the parser.
`key` lets a library be parsed once for all the tools that include it. The
[sample project](https://github.com/Autessa-Inc/autessa-cdk-sample) builds every tool this way in `infra/define.ts`.

How it decides:

- **Roots.** Every statement in a root part, every top-level statement that isn't a declaration (a call, an assignment,
  an IIFE), and every declaration whose initializer may run code is kept.
- **Reachable declarations.** A top-level function, class, `const`, `let` or `var` is kept when kept code names it.
- **Namespace objects.** For `const Db = { get() {...}, put() {...}, LIMIT: 5 }`, only the members reached as `Db.get`
  or `Db['get']` (and `this.x` from a kept member) are kept. Any other use of `Db` (passing it as a value, `Db[expr]`,
  spreading it, `Object.keys(Db)`) keeps it whole. A member that's written (`Db.x = ...`) is kept.
- **When unsure, it keeps.** A name used anywhere in kept code counts as a use, even a local that shadows a top-level
  name. The output is your source with whole statements and members removed, in the same order, so line-level
  behavior doesn't change.
- **Fallback.** A part that doesn't parse on its own, or that could run on into the part before it, can't be shaken.
  `shakeScript` then returns the parts joined whole (`shaken: false`) with a warning. During `deploy` and
  `test --before-deploy` it throws instead, so nothing ships unshaken by accident. Pass `failOnFallback` to choose
  yourself.

To see why a tool is large, set `AUTESSA_SHAKE_DEBUG` to its name (or `*`) and run `build`: it prints which namespace
objects were kept whole and why, which were kept in part, and what was removed. The same is in the result's `info`.
The usual cause is a namespace used as a value: call its members by name instead.

Don't replace shared code with tool-to-tool calls to save size. Each call to another tool is a separate round trip to
Autessa, slower than a function call, and every call counts against the limit on calls a single run can make, so a
tool that fans out to helper tools fails sooner under real load. Share code as libraries and let the shaker trim them;
call another tool only for work that needs that tool's own access.

Declare every input in the tool's `inputSchema`. Its properties become the tool's arguments (with `description`, and
`required` for the ones the agent must pass); an agent can't call a tool that has none.

## Published agents keep their tools

A published agent keeps its own copy of each tool it uses: the script, description and arguments, as they were when
the agent was published. A deploy that changes a tool but not the agent leaves the published agent running the old
tool, or failing if the old copy had no arguments. A tool that names other resources (`{{ref:...}}`) is also written
again after the agents a deploy updated were published.

So after a deployment succeeds, `deploy` names every agent that the deploy updated, or that uses a tool the
deploy created or updated: it prints them, returns them as `agentsToRepublish` on each target (`--json` too), and
`agentsToRepublish(manifest, changes)` computes the same list. Publish those agents again in Autessa before people
use them. Keeping tools small (above) keeps this list short: a helper change then touches only the tools, and the
agents, that use it.

## Use it from code

```ts
import { diff, deploy, renderDiffMarkdown } from '@autessa/cdk';

const previews = await diff({ projectDir: '.', stage: 'dev' });
console.log(renderDiffMarkdown(previews[0].target.label, previews[0].target.tenant, previews[0].preview));
```
