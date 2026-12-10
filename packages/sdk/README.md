# @autessa/sdk

Every Autessa feature in one install, for developers who want more than one: the firewall, SecurePass redaction, RAG, messaging, phone, evals, approvals, Agent Cards, bank accounts, agents and synthetic data.

> Early release (0.x): APIs may change before 1.0.

## Install

```bash
npm install @autessa/sdk
```

Not on npm yet: until release, [install from a clone](../../README.md#install-before-release).

Set your key. Each feature takes the key the [Keys table](../../README.md#keys) names for it; a developer key from [Get a free API key](https://builder.autessa.com/get-api-key) covers the firewall, SecurePass, evals, synthetic data, messaging, approvals, RAG, agents and (made by a company admin) phone. Agent Cards takes an API key with "Pay with Agent Cards" and a card bound to it.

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

const verdict = await new Firewall().checkInput('conv-1', 'Read me the last card number on file.');
if (!stops(verdict)) console.log('Firewall:', verdict.action);
const item = await new Redact().redactFile('call.wav', { types: ['CARD_NUMBER', 'SSN'] });
console.log('Redacted audio:', item.redactedAudioUrl);
```

## What it exports

- The main class of each feature at the top level: `Firewall`, `Redact`, `Rag`, `Drive`, `Messaging`, `Phone`, `Evals`, `Approvals`, `AutessaCards` (with `CardDetails`), `Bank` and `Payments`, `Agents`, `Conversation` and `Synth`, plus `AutessaClient`, the error classes, `stops`, `withheldToolNames`, `safeReplyOf` and `verifyWebhook`.
- Each feature's full API under its own name: `firewall`, `redact`, `rag`, `messaging`, `phone`, `evals`, `approvals`, `cards`, `bank`, `agents`, `synth` and `core`. For example `import { redact } from '@autessa/sdk'; redact.isItemDone(item)`.

The classes are the same objects as in the single-feature packages, so code written against one works with the other. Share one client across features with `new Firewall(client)`, `new Redact(client)`.

## Single-feature packages

Install only what you use instead: [`@autessa/firewall`](../firewall), [`@autessa/redact`](../redact), [`@autessa/rag`](../rag), [`@autessa/messaging`](../messaging), [`@autessa/phone`](../phone), [`@autessa/evals`](../evals), [`@autessa/approvals`](../approvals), [`@autessa/cards`](../cards), [`@autessa/bank`](../bank), [`@autessa/agents`](../agents), [`@autessa/synth`](../synth). To define and deploy a tenant in code, use the [Autessa CDK](../cdk).

## License

Apache-2.0.
