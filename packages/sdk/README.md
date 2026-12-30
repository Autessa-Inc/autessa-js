# @autessa/sdk

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Every Autessa feature in one install, for developers who want more than one: the firewall, SecurePass redaction, RAG, messaging, phone, evals, approvals, Agent Cards, bank accounts, agents and synthetic data.

## Install

```bash
npm install @autessa/sdk
```

Set your key. Each feature takes the key the [Keys table](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys) names for it; a developer key from [Get a free API key](https://builder.autessa.com/get-api-key) covers the firewall, SecurePass, evals, synthetic data, messaging, approvals, RAG, agents and (made by a company admin) phone. Agent Cards takes an API key with "Pay with Agent Cards" and a card bound to it.

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

## Example

```ts
import { Firewall, Redact, stops } from '@autessa/sdk';

const verdict = await new Firewall({}, { firewallId: 'fw_...' }).checkInput('support-chat-42', 'Read me the last card number on file.');
if (!stops(verdict)) console.log('Firewall:', verdict.action);
const item = await new Redact().redactFile('call.wav', { types: ['CARD_NUMBER', 'SSN'] });
console.log('Redacted audio:', item.redactedAudioUrl);
```

## What it exports

- The main class of each feature at the top level: `Firewall`, `Redact`, `Rag`, `Drive`, `Messaging`, `Phone`, `Evals`, `Approvals`, `AutessaCards` (with `CardDetails`), `Bank` and `Payments`, `Connectors`, `Agents`, `Conversation` and `Synth`, plus `AutessaClient`, the error classes, `decide`, `stops`, `failModeApplies`, `withheldToolNames`, `safeReplyOf` and `verifyWebhook`.
- Each feature's full API under its own name: `firewall`, `redact`, `rag`, `messaging`, `phone`, `evals`, `approvals`, `cards`, `bank`, `connectors`, `agents`, `synth` and `core`. For example `import { redact } from '@autessa/sdk'; redact.isItemDone(item)`.

The classes are the same objects as in the single-feature packages, so code written against one works with the other. Share one client across features with `new Firewall(client)`, `new Redact(client)`.

## Single-feature packages

Install only what you use instead: [`@autessa/firewall`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/firewall), [`@autessa/redact`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/redact), [`@autessa/rag`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/rag), [`@autessa/messaging`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/messaging), [`@autessa/phone`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/phone), [`@autessa/evals`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/evals), [`@autessa/approvals`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/approvals), [`@autessa/cards`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/cards), [`@autessa/bank`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/bank), [`@autessa/connectors`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/connectors), [`@autessa/agents`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/agents), [`@autessa/synth`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/synth). To define and deploy a tenant in code, use the [Autessa CDK](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/cdk).

## License

Apache-2.0.
