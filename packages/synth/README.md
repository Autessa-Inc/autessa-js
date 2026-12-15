# @autessa/synth

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Test and demo without real customer data. For developers who need realistic rows for tests, demos and evaluations: synthetic data from a description.

```ts
import { Synth } from '@autessa/synth';

const synth = new Synth(); // reads AUTESSA_API_KEY
const { schema } = await synth.proposeSchema({ description: 'support tickets for a bike shop' });
const { rows } = await synth.generate({ description: 'support tickets for a bike shop', columns: schema.columnDefinitions, rowCount: 20 });
console.log(rows[0]);
```

With only a description, `generate` proposes the columns itself: `await synth.generate({ description: 'support tickets for a bike shop', rowCount: 20 })`.

## Install

```bash
npm install @autessa/synth
```

A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)). Set it:

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

## Larger sets: jobs

```ts
const jobId = await synth.createJob({ name: 'tickets', description: 'support tickets', rowCount: 5000, writeMode: 'REVIEW' }); // API keys write jobs to a file (DATASET_FILE, the default); export it when done
const job = await synth.waitForJob(jobId);          // stops at AWAITING_REVIEW, or when finished
const { rows, batchId } = await synth.preview(jobId);
await synth.excludeRows(jobId, batchId!, [3, 7]);
await synth.approve(jobId);
await synth.waitForJob(jobId);
```

## Use the rows elsewhere

The helpers return plain data, so this package needs no other Autessa package:

```ts
import { toEvalCases, toSeed } from '@autessa/synth';

const cases = toEvalCases(rows, { user: 'question', expectedOutcome: 'expected', agentInstructions: 'You help with orders.' });
// each case is what evals.grade() takes

const seed = toSeed(rows, ['orderId', 'status']);
// for a test file's seed: block, or harness.table('Orders').seed(...seed)
```

## Reference

| Method | |
|---|---|
| `proposeSchema({ description, examples? })` | Suggested columns: `{ schema, suggestedTableName? }` |
| `generate({ description?, columns?, rowCount?, examples? })` | A small set right away: `{ rows, rowCount, rejectedRowCount }`. Without columns, they are proposed from the description |
| `createJob(options)` | Starts a job; returns its id |
| `getJob(jobId)` / `listJobs()` | Job state |
| `waitForJob(jobId, { untilReview?, intervalMs?, timeoutMs? })` | Polls until it finishes or waits for review |
| `preview(jobId, { batchIndex? })` | One staged batch, as plain rows |
| `approve` / `discard` / `cancel` | Finish, throw away, or stop a job |
| `append(jobId, n)` / `excludeRows(jobId, batchId, rowIndexes)` / `regenerateBatch(jobId, batchId)` | Shape the set before approving |
| `export(jobId, { format? })` | `{ downloadUrl }` for a file job (its format is the job's `fileFormat`) |
| `toEvalCases(rows, mapping)` / `toSeed(rows, columns?)` | Plain-data helpers |

## License

Apache-2.0.
