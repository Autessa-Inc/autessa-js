# @autessa/messaging

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Send SMS and email from your code or your agent without wiring up a messaging provider. For teams on Autessa: messages go out through the numbers and senders your company already set up.

## Quickstart

**1. Install**

```bash
npm install @autessa/messaging
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Send**

```ts
import { Messaging } from '@autessa/messaging';

const messaging = new Messaging();
const sms = await messaging.sendSms({ to: '+15555550123', body: 'Your order 1042 has shipped.' });
console.log(sms);
```

Expected output:

```
{ messageId: 'sms_5d1a', status: 'queued' }
```

## Reference

| Method | |
|---|---|
| `sendSms({ to, body, from? }, { sessionId? })` | `from` defaults to your company's number |
| `sendEmail({ to, subject, body, html? }, { sessionId? })` | Set `html: true` when `body` is HTML |

- **Errors:** if the message tool reports a problem, such as no SMS number set up, you get a `ToolError` with the reason.
- **`sessionId`:** pass it to tie the message to a conversation. To have an external agent's firewall config apply, send it with `firewall.runAutessaTool(conversationId, 'send_sms', { to, body }, { subjectId })` from `@autessa/firewall` instead.

## License

Apache-2.0.
