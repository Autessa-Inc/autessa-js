# @autessa/approvals

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Keep a person in the loop before your agent does something risky. For developers whose agents move money, send messages or change records: ask a person to approve the action and wait for the answer. Approvers decide in Autessa.

## Quickstart

**1. Install**

```bash
npm install @autessa/approvals
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Ask and wait**

```ts
import { Approvals } from '@autessa/approvals';

const approvals = new Approvals();
const { approvalId } = await approvals.request({ title: 'Refund $120 to order 1042?', details: 'Customer reports the item arrived damaged.', timeout: 900 });
const { decision, by } = await approvals.wait(approvalId);
console.log(decision, by);
```

Expected output, once someone approves:

```
APPROVED lead@example.com
```

## Reference

| Method | |
|---|---|
| `request({ title, details?, approvers?, timeout? })` | Returns `{ approvalId }` |
| `wait(approvalId, { intervalMs?, timeoutMs? })` | `{ decision: 'APPROVED' or 'DENIED' or 'EXPIRED', by?, at? }` |
| `get(approvalId)` | The current state, including `PENDING` |
| `requestAndWait(req)` | Both steps in one call |

- `approvers` defaults to your company's approvers.
- If `timeout` (seconds, default 3600) passes with no decision, the result is `EXPIRED`.

## License

Apache-2.0.
