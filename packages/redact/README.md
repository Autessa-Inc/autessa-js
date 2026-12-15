# @autessa/redact

Part of the official [Autessa TypeScript SDK](https://github.com/Autessa-Inc/autessa-js) for the Autessa enterprise AI agent platform. Needs an Autessa API key: [get a free developer key](https://builder.autessa.com/get-api-key), or see [which key each package needs](https://github.com/Autessa-Inc/autessa-js#keys).

Keep card numbers and personal data out of your call recordings and transcripts. For contact-center and voice-agent teams that record calls. SecurePass removes personal details from the audio and the transcript, including:
- card numbers and bank details,
- SSNs,
- health data.

Redaction always runs on the whole recording. For a live call, upload the audio in chunks as the call happens, then finalize it at the end.

## Quickstart

**1. Install**

```bash
npm install @autessa/redact
```

**2. Set your key.** A developer key from [Get a free API key](https://builder.autessa.com/get-api-key) works ([which key for which package](https://github.com/Autessa-Inc/autessa-js/blob/main/README.md#keys)).

```bash
export AUTESSA_API_KEY="<keyId>:<secret>"
```

On Windows (PowerShell):

```powershell
$env:AUTESSA_API_KEY = "<keyId>:<secret>"
```

**3. Redact a recording**

```ts
import { Redact } from '@autessa/redact';

const redact = new Redact();
const item = await redact.redactFile('call.wav', { types: ['CARD_NUMBER', 'CARD_CVV', 'SSN'] });
console.log(item.status, item.redactions);
```

Expected output:

```
COMPLETED [ { type: 'CARD_NUMBER', startMs: 41200, endMs: 47900, channel: 0 } ]
```

`item.redactedAudioUrl` and `item.transcriptUrl` link to the results.

## Live calls: upload in chunks

```ts
const up = await redact.createUploader({ format: 'pcm16', sampleRateHz: 16000, channels: 2, externalId: 'call-1042' });
// As audio arrives:
up.write(0, callerBytes); // channel 0
up.write(1, agentBytes);  // channel 1
// When the call ends, finalize and wait for the redacted result:
const item = await up.finish();
```

- The uploader sends fixed-size chunks in order, each at most 5 MB, so a long call is never held in memory. It keeps only a chunk whose upload failed (network, timeout, 429 or 5xx), to send it again at the end.
- You can also call `createItem`, `appendChunk(itemId, seq, channel, bytes)` and `finalize(itemId)` yourself.
- Finalize only queues the item; a worker then joins the chunks. `finalize` and `finish` wait for the finished item by default. With `{ wait: false }` you get status `QUEUED` at once, and `waitForItem(itemId)` waits for the result. A chunked item reads `RECEIVING`, `QUEUED`, `ASSEMBLING`, then the normal statuses. `FAILED` carries `errorCode` and `error`. `EXPIRED` means it was never finalized and its chunks were deleted (`errorCode` is `ABANDONED`). Autessa sweeps uploads left untouched for 72 hours.
- `language` (`en`, `es` or `auto`) on `createItem` and `createUploader` reaches transcription.
- `finalize` sends how many chunks went on each channel: a bare number for one channel, `{ "0": 12, "1": 11 }` for two. The uploader does this for you.
- If the server reports missing chunks, finalize sends each one again once, from `resend`, and finalizes again. If chunks are still missing (or there is no `resend`), it raises a `ValidationError` with code `MISSING_CHUNKS` that names each missing channel and seq.

```ts
// Your own upload loop: say where to get a chunk again, for example from your recording on disk.
await redact.finalize(itemId, {
  totalChunks: { '0': 42, '1': 40 },
  resend: (channel, seq) => readChunkFromRecording(channel, seq),
});

// The uploader keeps failed chunks itself; give it a resend source for anything else.
const up2 = await redact.createUploader({ format: 'mulaw', sampleRateHz: 8000, channels: 1 }, { resend: readChunkFromRecording });
```

## Audit evidence

```ts
const evidence = await redact.waitForEvidence(item.itemId); // or getEvidence(itemId, { waitSeconds: 60 })
const { valid } = await redact.verifyEvidence(evidence);
const pdf = await redact.getEvidence(item.itemId, { format: 'pdf' }); // Uint8Array once ready
```

The result is a signed report you can use as PCI DSS or HIPAA audit evidence. It contains:
- what was redacted, by type and time span (never the values themselves);
- the second-pass check: the redacted audio is transcribed again to confirm no protected digits remain;
- the model and rule versions, and timestamps;
- an HMAC signature in `signature`.

The second pass runs on the first request. Until it finishes, `getEvidence` returns `{ status: 'VERIFYING' }` (HTTP 202), which is not an error. `status` then becomes `READY`, or `UNAVAILABLE` or `FAILED` with a `reason`. `verifyEvidence(doc)` asks the server whether the document is unchanged and was signed with your company's key.

## Reference

| Method | |
|---|---|
| `redactFile(pathOrBytes, options)` | Uploads and redacts one file. Waits for the result by default; pass `wait: false` to return right away |
| `redact({ audioUrl } or { uploadId } or { s3Uri })` | Redacts audio the service fetches itself |
| `submitJob(req)`, `getJob`, `listJobs()`, `listJobItems(jobId)`, `retryFailed`, `waitForJob` | Batch jobs |
| `getItem`, `getItemByExternalId`, `deleteItem`, `waitForItem` | Single items |
| `createItem`, `appendChunk`, `finalize(itemId, { totalChunks?, resend?, wait? })`, `createUploader(req, { chunkBytes?, resend? })` | Chunked upload |
| `getEvidence(itemId, { format?, waitSeconds? })`, `waitForEvidence`, `verifyEvidence(doc)` | Signed evidence report, and its signature check |
| `listReviewQueue()`, `getReviewMedia`, `submitReview` | Human review |
| `createUploads`, `getBucketAccess` | Presigned uploads, and access to your own bucket |

Redaction types (pass them as `types`):
- **Payment and identity:** `CARD_NUMBER`, `CARD_EXPIRY`, `CARD_CVV`, `SSN`, `BANK_ACCOUNT`, `ACCOUNT_NUMBER`, `DATE_OF_BIRTH`, `PHONE`, `EMAIL`, `ADDRESS`, `NAME`.
- **Health and national IDs:** for example `MRN`, `MEDICARE_MBI` and `NATIONAL_ID_MX`. These stay off until your company turns them on.

## Errors and retries

- Failures raise `AutessaError` or one of its subclasses, with `status`, `code`, `message` and `requestId`.
- Out of credit is a 402 `BudgetError` (`hint`: add credit to the account, then try again). It is never retried.
- Busy and gateway errors are retried for you. Chunk uploads are safe to retry.
- List methods return an async iterator over every page.

## License

Apache-2.0.
