# @autessa/autessascript-types

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform.

Catch mistakes in AutessaScript tools before you deploy them. For developers editing `.as` files in VS Code and other editors: autocomplete and type checks. It covers the whole `autessa.*` SDK (every namespace, method, request and response) and the built-in helpers (`variables`, `response`, `api`, `llm`, `secrets`, `notify`, `metrics`, `queues.headroom`, `files.tables`, `buckets.sendWebhook` and the rest).

## Quickstart

**1. Install**

```bash
npm install --save-dev @autessa/autessascript-types
```

**2. Treat `.as` files as JavaScript** in `.vscode/settings.json`:

```json
{ "files.associations": { "*.as": "javascript" } }
```

**3. Add two lines to the top of a script**

```js
/// <reference types="@autessa/autessascript-types" />
// @ts-check
const { ok, data, errors } = autessa.autessadb.query.getData({ tableId: 'tbl_orders', page: 1 });
if (!ok) {
  response.setResponse(JSON.stringify({ error: errors[0] }));
} else {
  response.setResponse(JSON.stringify({ count: data.rows.length }));
}
```

Expected result: typing `autessa.` lists every namespace, and hovering a method shows what it does and whether it changes data. A typo such as `autessa.autessadb.query.getDta` is underlined:

```
Property 'getDta' does not exist on type '{ ... }'. Did you mean 'getData'?
```

Both added lines are comments, so the script runs unchanged in Autessa. No API key is needed for this package.

## What the types know

- **Envelopes:** every `autessa.*` call returns `{ ok, data, errors }`. With `// @ts-check`, the editor reminds you to check `ok` before you use `data`.
- **Reads and changes:** methods that change data say so in their description. These are the calls blocked in read-only runs.
- **Synchronous:** the sandbox has no event loop, so `fetch` and `setTimeout` don't exist in scripts. Use `api.get(...)` and `waitUtils.sleep(...)` instead.
- **Variables:** `variables.get('name')` returns a string, or `null`.
- **Streaming:** `responseStream` exists only in streaming runs, so guard it with `typeof responseStream !== 'undefined'`.
- **Bank accounts and payments:** a bank connection is a normal connector, so `bank.*` and `payments.*` use the connections this script may use, exactly as `connector.getAuth` does: the ones the person it runs as owns or has been shared, the ones shared with the app a visitor uses, and the ones shared with the whole company. Find them with `connector.listConnectors()`. `bank.authNumbers` and `payments.nachaFile` return full account numbers, so keep them out of models and logs. Each call returns JSON text of `AutessaScript.BankResult<T>`: check `success`, then branch on `code` (`CONNECTOR_NOT_FOUND` also means not shared with you). Banks are connected only on the Autessa Connectors tab, so there is no link or token method.

## Updating

The types list exactly the `autessa.*` methods a script can call at runtime, with the names the runtime gives them (for example `autessa.app.get` and `autessa.connectors.gmail.all`). They are generated from the platform's SDK manifest, the same file the runtime builds `autessa` from:

```bash
node scripts/sync-autessascript-sdk.mjs --platform <platform checkout>   # from the repo root (maintainers): refresh data/sdk-manifest.json and the CDK's method list, then regenerate
npm run generate                                                  # regenerate index.d.ts from the checked-in data/sdk-manifest.json
```

A test fails when the declared tree and the CDK's list of runtime methods differ.

## License

Apache-2.0.
