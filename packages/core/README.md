# @autessa/core

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Call any Autessa endpoint, or check Autessa webhooks, with keys, retries and errors handled. For developers who need an endpoint no feature package wraps yet. It is the shared client behind every Autessa package: keys, retries, typed errors, one pagination iterator, webhook checks, and typed API models.

You rarely install this directly, because every feature package brings it. Use it to call an endpoint that has no wrapper yet, or to check webhooks.

## Quickstart

**1. Install**

```bash
npm install @autessa/core
```

**2. Set your key.** Each feature takes a different key; see [which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Call any endpoint**

```ts
import { AutessaClient } from '@autessa/core';

const client = new AutessaClient();
for await (const job of client.paginate({ method: 'GET', path: '/clients/call-redaction/jobs' })) {
  console.log(job.jobId, job.status);
}
```

Expected output (one line per job, across every page):

```
job_8f2c COMPLETED
job_77a1 RUNNING
```

## Extra headers

When a proxy or gateway in front of the API needs a header of its own, set it once for every Autessa package:

```bash
export AUTESSA_EXTRA_HEADERS='{"X-Example": "value"}'
```

or in code: `new AutessaClient({ headers: { 'X-Example': 'value' } })`. For the same header, the option wins. Extra headers can't replace your key or the headers the client sets for each request. A malformed one throws an `AutessaError` with code `invalid_headers`, which names the header and never its value.

## Signed requests (optional)

An API key sent on its own works like a password: anyone who sees it can use it. With a request signing key, the client also signs every request (RFC 9421 HTTP Message Signatures, with both an ECDSA P-256 and a post-quantum ML-DSA-44 signature), so a copied key alone is not enough, and a request changed on the way is refused.

1. Make a key and keep its file private, like a password:

   ```ts
   import { writeFileSync } from 'node:fs';
   import { generateRequestSigningKey } from '@autessa/core';

   const key = await generateRequestSigningKey();
   writeFileSync('autessa-signing-key.json', key.toJson(), { mode: 0o600 });
   console.log(key.label(), key.publicKeyBase64());
   ```

2. Register its public key for your API key, as the key's owner: `autessa api-keys signing-key --api-key-id <apiKeyId> --public-key <base64>`. The CLI can also make the key file: `autessa signing-key generate --out <file>` writes it and prints the public key to register.

3. Give the client the key: `new AutessaClient({ requestSigningKey: 'autessa-signing-key.json' })`, or set `AUTESSA_REQUEST_SIGNING_KEY` to the file's path or its JSON. Every package built on the client then signs.

Each request then carries `Content-Digest`, `Autessa-Session`, `Signature-Input` and `Signature` headers; every attempt, retries included, is signed afresh. Without a signing key nothing changes, and unsigned API keys keep working. Once a key has a registered signing key, every request with it should be signed: Autessa logs the ones that aren't while this rolls out, and will refuse them after notice. Signing needs Node 20.19 or later (or a current browser, Deno or Bun); the crypto packages load only when a key is set. A key that can't be read fails the first request with code `invalid_signing_key`, before anything is sent.

## Check a webhook

Autessa signs webhooks with `X-Autessa-Signature: sha256=<hex>` over `"<timestamp>.<raw body>"`, and sends the timestamp in `X-Autessa-Timestamp`. Verify the raw body, before you parse the JSON:

```ts
import { verifyWebhook } from '@autessa/core';

const ok = await verifyWebhook(rawBody, req.headers['x-autessa-signature'], req.headers['x-autessa-timestamp'], process.env.WEBHOOK_SECRET!);
if (!ok) return res.status(401).end();
```

It returns `false` for a wrong signature, or a timestamp more than 5 minutes off (pass another tolerance in seconds as the 5th argument).

## Reference

| | |
|---|---|
| `new AutessaClient(options?)` | `apiKey`, `baseUrl`, `timeoutMs` (30 000), `maxAttempts` (5), `retry: { baseDelayMs, maxDelayMs }`, `headers`, `fetch` |
| `client.request(opts)` | `method`, `path`, `query`, `body` (JSON) or `rawBody`, `headers`, `idempotencyKey` (`false` for none), `resourceId`, `signal`, `timeoutMs`, `responseType` |
| `client.get / post / put / delete` | Shortcuts for `request` |
| `client.paginate(opts, style?)` | Iterates every item. Detects the page style (`cursor`, `bodyCursor`, `after`, `page`), or takes one |
| `verifyWebhook(rawBody, signature, timestamp, secret, toleranceSec?)` | `Promise<boolean>` |
| `listAgentTools(client)`, `invokeAgentTool(client, name, input)` | The agent tools this key may run |
| `pollUntil(check, done, options)` | Polls with an interval and a timeout |
| Types | Every API model, for example `FirewallInspectRequest`, `RedactItem`, `ManifestV2` |

Table, Drive and agent calls need `?resourceId=` equal to the table or agent id. The client adds it from the body's `tableId` or `agentId`.

## Errors and retries

- Every failure is an `AutessaError` with `status`, `code`, `message`, `requestId`, `details`, and `hint` when there is one.
- Subclasses: `AuthError` (401), `BudgetError` (402), `PermissionError` (403), `NotFoundError` (404), `ValidationError` (400, 422), `RateLimitError` (429), `ServerError` (5xx), `ConnectionError` and `TimeoutError` (no response), and `ToolError` (an agent tool ran but reported an error).
- The client reads all of the API's error shapes for you.
- A 401 or 403 caused by the key gets a `hint` that names the feature, the key that works for it, and where to set it, next to the server's own message. The table behind it is `KEY_REQUIREMENTS`; `keyHintFor(path)` gives the hint for a path.
- 429, 502, 503 and 504 are retried up to 5 attempts with backoff, honoring `Retry-After`.
- Every POST carries an `Idempotency-Key` that stays the same across retries, so an action never runs twice.

## Out of credit

When the account is out of credit, the API answers 402 and the call raises `BudgetError`. Its `code` is the server's code (else `BUDGET_EXCEEDED`), and its `hint` says: "This account is out of credit. Add credit to the account, then try again." A 402 is never retried.

```ts
import { BudgetError } from '@autessa/core';

try {
  await redact.redactFile('call.wav');
} catch (err) {
  if (err instanceof BudgetError) console.error(err.hint);
  else throw err;
}
```

## License

Apache-2.0.
