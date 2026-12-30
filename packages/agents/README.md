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

## Say who is using the agent

```ts
const { reply } = await agents.start({ agentId: 'ag_123', message: 'Where is my order?', subjectId: 'customer-42' });
```

`subjectId` is your own ID for the person, at most 200 characters. With it, they stay the same person in all their conversations with your agents: they can verify with the authenticator app they set up under this ID (`totp.enroll` in `@autessa/firewall`), and wrong answers, lockouts and limits for each person count for them. Without it, each conversation counts by itself.

- **Only from your own server,** with an API key that isn't allowed on any website. Otherwise the call is refused (400). Take the ID from your own sign-in, never from the browser.
- **It can't change later in the conversation.** When the person changes, start a new one.
- **It isn't `externalId`.** That one only reaches the agent's tools, and doesn't tell Autessa who the person is.
- **Two of your apps that use the same ID** mean the same person.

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
| `start({ agentId, message, subjectId?, externalId?, metadata? })` | Opens a conversation and sends the first turn. Returns `{ conversationId, reply, output, ... }` |
| `send(conversationId, message, options?)` | One turn. `message` is text or a list of input parts |
| `create(agentId, { subjectId? })` | Opens a conversation with no turn yet |
| `get(conversationId)` | The conversation's record |
| `status(conversationId)` | `IN_PROGRESS`, `CLOSED` or `NOT_FOUND` |
| `close(conversationId)` / `revive(conversationId)` | End it, or reopen it |
| `uploadFile` / `uploadImage` / `uploadAudio` | Returns `{ s3Uri, mimeType }` for an input part |
| `conversation(agentId, { subjectId? })` | A `Conversation` you keep calling `send` on |

- `externalId` and `metadata` reach the agent's tools as environment variables (`externalId`, and one per metadata key).
- A conversation this client didn't start needs the agent id: `send(id, message, {}, agentId)`.
- The agent's own firewall applies on the server.
- Errors are typed (`AuthError`, `NotFoundError`, `BudgetError`...); 429 and 5xx are retried.

## License

Apache-2.0.
