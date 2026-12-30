# @autessa/phone

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Put your agent on a phone line without running telephony yourself. For teams building voice agents. Autessa handles the call itself:
- the phone line and speech,
- the firewall's voice checks,
- redaction after the call.

The brain is an Autessa agent, or your own agent over a websocket.

## Quickstart

**1. Install**

```bash
npm install @autessa/phone
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works when a company admin made it (you are one in the company you get when you sign up). Otherwise use an API key from Settings → API keys with the Phone numbers permission ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Get a number for an agent**

```ts
import { Phone } from '@autessa/phone';

const phone = new Phone();
const number = await phone.setupAssistant({ agentId: 'ag_123', areaCode: '206', greeting: 'Thanks for calling. How can I help?' });
console.log(number.phoneNumber);
```

Expected output:

```
+12065550147
```

## Use your own agent

```ts
await phone.connectExternalAgent({ numberId: number.numberId, url: 'wss://agent.example.com/calls', mode: 'TEXT', firewallId: 'fw_...', redactAfterCall: true });
```

| Mode | Autessa does | Your server receives | Your server sends |
|---|---|---|---|
| `TEXT` | Speech-to-text, text-to-speech and turn-taking | `start`, `prompt { text, final }`, `dtmf` | `text`, `transfer`, `hangup` |
| `AUDIO` | The phone line only | 8 kHz mu-law audio: `start`, `media`, `dtmf`, `mark`, `stop` | `media`, `clear`, `mark`, `transfer`, `hangup` |

Helpers for your websocket server:
- `parseServerMessage(data)` reads a message from Autessa.
- `reply.text('Hello')`, `reply.media(b64)`, `reply.clear()`, `reply.transfer('+1...')` and `reply.hangup()` build your replies.
- `encodeClientMessage(msg)` turns a reply into the text you send.
- `createMessageHandler({ onStart, onMedia, onDtmf, onStop, onPrompt, onMark, onTransferNotAllowed, onError })` routes each message to its callback.

### Refused transfers

When your agent asks to `transfer` to a number that is not on the company's (or the number's) transfer list, Autessa sends `{ "event": "error", "code": "TRANSFER_NOT_ALLOWED", "message": "..." }`. The call goes on and the connection stays open: nothing throws. Handle it with `onTransferNotAllowed` (or `onError`), or check `isTransferNotAllowed(msg)`, and tell the caller what happens next.

```ts
const handle = createMessageHandler({
  onPrompt: async (m) => { /* your agent's turn */ },
  onTransferNotAllowed: () => ws.send(encodeClientMessage(reply.text("I can't transfer you to that number. Can I help another way?"))),
});
ws.on('message', (data) => handle(String(data)));
```

## Reference

| Method | |
|---|---|
| `setupAssistant({ agentId } or { externalAgent }, areaCode?, country?, voice?, greeting?)` | Searches for a number, buys it and routes it, in one step |
| `connectExternalAgent({ numberId, url, mode, ... })` | Routes a number to your websocket (`wss://` only) |
| `listNumbers()` | Your numbers, across pages |
| `searchNumbers(req)`, `purchaseNumber(phoneNumber, routing?)`, `setRouting(numberId, routing)` | The individual steps |

## License

Apache-2.0.
