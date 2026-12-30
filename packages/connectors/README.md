# @autessa/connectors

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs a poweruser key (**Developer → Poweruser keys**) or an Autessa app's credential: see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Connect Autessa to any service that has an API, and call it with the sign-in handled for you. Autessa keeps the credential, renews it, and adds it to each request.

## Quickstart

```bash
npm install @autessa/connectors
```

Make a poweruser key under **Developer → Poweruser keys**. It acts as you. An Autessa app's credential works too if the app may use connectors; developer keys and API keys from Settings don't. Set it as `AUTESSA_API_KEY`.

```ts
import { Connectors } from '@autessa/connectors';

const connectors = new Connectors();
const setup = await connectors.setups.create({
  name: 'NinjaOne',
  method: 'CLIENT_CREDENTIALS',
  apiBaseUrl: 'https://app.ninjarmm.com',
  tokenUrl: 'https://app.ninjarmm.com/ws/oauth/token',
  scopes: 'monitoring',
  clientId: process.env.NINJA_CLIENT_ID!,
  secret: process.env.NINJA_CLIENT_SECRET!,
});
const { connection } = await connectors.connect(setup.providerId);

const res = await connectors.request(connection!.connectorId, { path: '/v2/devices', query: { pageSize: 50 } });
if (res.ok) console.log(res.json());
else console.log('NinjaOne answered', res.status, res.body);
```

Create the setup and connect once. After that, find the connection with `connectors.list()`.

## Setups and connections

- **A setup** says how to connect to one service. **A connection** is made with a setup, and is what you call the service through.
- **Both are private to you** until you share them with people, teams, company roles or the whole company. `READ` uses it, `WRITE` also changes it, `ADMIN` also shares it.
- **Sharing a setup** lets people connect with it. Nobody sees the saved secret or key, not even you.
- **Sharing a connection** lets people call the service as that connection, with everything its credential can do. Share it only with people who should have that access.
- **They are the same everywhere.** What you make here also shows under **Connectors → Custom API** in Autessa, in the CLI, and to scripts as `connector.request`.

## Five ways to connect

| `method` | Use it when |
|---|---|
| `SIGN_IN` | Each person signs in to the service (OAuth) |
| `CLIENT_CREDENTIALS` | The service gives you a client ID and secret, and nobody signs in |
| `SIGNED_KEY` | The service trusts a private key, such as a Google service account |
| `API_KEY` | The service gives you a fixed key or token |
| `BASIC` | The service takes a username and password |

With `SIGN_IN`, connecting gives you an address to open in a browser. Register the redirect address with the service first: `await connectors.setups.redirectUrl()`.

## Each person's own key

Set `ownCredentials: true` on an `API_KEY`, `BASIC` or `CLIENT_CREDENTIALS` setup and it holds no key of its own. Share it, and each person gives theirs when they connect:

```ts
await connectors.connect(setup.providerId, { secret: myKey });
```

## Files

```ts
const upload = await connectors.request(id, {
  method: 'POST', path: '/files', form: [{ name: 'file', fileName: 'report.pdf', contentType: 'application/pdf', content: pdfBytes }],
});
const download = await connectors.request(id, { path: '/files/42', binary: true });
const bytes = download.bytes();
```

Files can be up to 25 MB.

## Custom logic

For a service that signs in or takes requests in its own way, give the setup a `script`: JavaScript with any of these functions.

| Function | What it does |
|---|---|
| `signInUrl(ctx)` | Returns the address people sign in at, or `{ url, values }` to carry values through the sign-in |
| `getToken(ctx)` | Gets or renews the token from anything the service sent back (`ctx.callback`), and returns `{ accessToken, refreshToken, expiresIn, baseUrl, values }` |
| `prepareRequest(ctx)` | Changes each request before it is sent, and returns it |

```ts
await connectors.setups.create({
  name: 'Acme', method: 'API_KEY', apiBaseUrl: 'https://api.acme.example', secret: process.env.ACME_KEY!,
  script: `function prepareRequest(ctx) {
    ctx.request.headers['X-Tenant'] = 'main';
    return ctx.request;
  }`,
});
```

The script can use the `api`, `cryptoUtils`, `mathUtils` and `waitUtils` helpers. It runs once when you save, so a mistake shows up right away.

## Methods

| Method | What it does |
|---|---|
| `connectors.list()`, `get(connectorId)` | The connections you can use |
| `connectors.connect(providerId, { name?, clientId?, secret? })` | Connects with a setup. Gives `authorizationUrl` for `SIGN_IN`, `connection` for the rest |
| `connectors.reconnect(connectorId, { clientId?, secret? })` | Connects again, keeping the ID and sharing |
| `connectors.request(connectorId, { method?, path?, query?, headers?, body?, file?, form?, binary?, timeoutSeconds? })` | Calls the service |
| `connectors.update(connectorId, { name?, isActive? })`, `delete(connectorId)` | Renames, turns on or off, or deletes a connection |
| `connectors.share(connectorId, changes, { replace? })` | Shares a connection |
| `connectors.setups.list()`, `get`, `create`, `update`, `delete`, `redirectUrl()` | The setups |
| `connectors.setups.share(providerId, changes, { replace? })` | Shares a setup |

```ts
await connectors.setups.share(setup.providerId, [{ principal: { type: 'TEAM', id: teamId }, level: 'READ' }]);
await connectors.share(connection!.connectorId, [{ principal: { type: 'COMPANY' }, level: 'READ' }]);
```

## Good to know

- `request` returns the service's own answer, so check `res.ok`. It throws an `AutessaError` only when the service couldn't be reached or you can't use the connection.
- `request`, `connect` and saving a setup are never retried for you, so nothing reaches the service twice because of the SDK. The one exception is a 401, when Autessa renews the credential and tries again.
- `setups.update` needs every setting. One you leave out is cleared, except `secret`, `privateKey` and `clientCertificate`.
- For a service that asks for a certificate (mutual TLS), set `clientCertificate` to PEM text with the certificate and its private key.
- When `connection.needsReconnect` is true, its owner connects it again with `reconnect`.

## License

Apache-2.0.
