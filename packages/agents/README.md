# @autessa/agents

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Use the agents you built on Autessa from your own app or backend. For developers putting an Autessa agent behind their own UI: start a conversation, send turns, read the reply, upload files.

```ts
import { Agents } from '@autessa/agents';

const agents = new Agents(); // reads AUTESSA_API_KEY
const { conversationId, reply } = await agents.start({ agentId: 'ag_123', message: 'Where is order A1001?' });
console.log(reply);
console.log((await agents.send(conversationId, 'Can I change the address?')).reply);
```

## Install

```bash
npm install @autessa/agents
```

A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works. It acts as you, so it reaches only the agents you can open ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)). Set it:

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

## A conversation object

```ts
const chat = await agents.conversation('ag_123');
console.log(await chat.send('Hi, I need help with a refund.'));
console.log(await chat.send('Order A1001.'));
await chat.close();
```

## Files, images and audio

```ts
const pdf = await agents.uploadFile('ag_123', bytes, { fileExtension: 'pdf' });
const r = await agents.send(conversationId, [
  { inputType: 'TEXT', content: 'What does this invoice say?' },
  { inputType: 'FILE', ...pdf },
]);
```

Uploads go straight to a presigned link with the Content-Type the link was signed for. Your API key isn't sent with them.

## Reference

| Method | |
|---|---|
| `start({ agentId, message, externalId?, metadata? })` | Opens a conversation and sends the first turn. Returns `{ conversationId, reply, output, ... }` |
| `send(conversationId, message, options?)` | One turn. `message` is text or a list of input parts |
| `create(agentId)` | Opens a conversation with no turn yet |
| `get(conversationId)` | The conversation's record |
| `status(conversationId)` | `IN_PROGRESS`, `CLOSED` or `NOT_FOUND` |
| `close(conversationId)` / `revive(conversationId)` | End it, or reopen it |
| `uploadFile` / `uploadImage` / `uploadAudio` | Returns `{ s3Uri, mimeType }` for an input part |
| `conversation(agentId)` | A `Conversation` you keep calling `send` on |

- `externalId` and `metadata` reach the agent's tools as environment variables (`externalId`, and one per metadata key).
- A conversation this client didn't start needs the agent id: `send(id, message, {}, agentId)`.
- The agent's own firewall policy applies on the server.
- Errors are typed (`AuthError`, `NotFoundError`, `BudgetError`...); 429 and 5xx are retried.

## License

Apache-2.0.
