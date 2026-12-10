import {
  AutessaError,
  ValidationError,
  type AutessaClient,
  type ClientLike,
  type Paginator,
  type PollOptions,
  pollUntil,
  resolveClient,
  type RedactAppendChunkResponse,
  type RedactBucketAccess,
  type RedactCreateItemRequest,
  type RedactCreateItemResponse,
  type RedactDeleteItemResponse,
  type RedactFinalizeResponse,
  type RedactItem,
  type RedactJob,
  type RedactRequest,
  type RedactReviewMedia,
  type RedactReviewRequest,
  type RedactSubmitJobRequest,
  type RedactSubmitJobResponse,
  type RedactUploadsRequest,
  type RedactUploadsResponse,
  type RedactEvidence,
  type RedactEvidenceVerification,
  type RedactionType,
} from '@autessa/core';

export type {
  RedactEvidence,
  RedactEvidenceStatus,
  RedactEvidenceSignature,
  RedactEvidenceVerification,
  RedactItem,
  RedactJob,
  RedactSpan,
  RedactRequest,
  RedactionType,
  RedactItemStatus,
  RedactCreateItemRequest,
  RedactSubmitJobRequest,
} from '@autessa/core';

/** A redaction request. Pass the redaction types as `types`. */
export type RedactRequestInput = Omit<RedactRequest, 'redact'>;
/** A batch job request. Pass the redaction types as `types`. */
export type SubmitJobRequest = Omit<RedactSubmitJobRequest, 'redact'>;

/** Options for redactFile: everything in RedactRequest except where the audio comes from. */
export type RedactOptions = Omit<RedactRequest, 'audioUrl' | 'uploadId' | 's3Uri' | 'sourceRoleArn' | 'redact'> & {
  /** File name sent with the upload. Defaults to the path's base name or `recording.wav`. */
  filename?: string;
  /** Wait for the redacted result (polling) when the server answers before it is done. Default true. */
  wait?: boolean;
  poll?: PollOptions;
  signal?: AbortSignal;
};

/** Chunks sent per channel, keyed by channel (`{ "0": 12, "1": 11 }`). A number means channel 0 only. */
export type TotalChunks = number | Partial<Record<'0' | '1', number>> | ReadonlyArray<number>;

/** An audio channel of a chunked item: 0, or 1 on a two-channel (stereo) item. */
export type Channel = 0 | 1;

/** Options for `createItem` / `createUploader`. `channels` is 1 (default) or 2. */
export type CreateItemRequest = Omit<RedactCreateItemRequest, 'redact'>;

/**
 * Gives back the bytes of one chunk so it can be sent again (`finalize` calls it for each chunk
 * the server reports missing). Return `undefined` when you no longer have that chunk.
 */
export type ResendSource = (
  channel: Channel,
  seq: number,
) => Uint8Array | Blob | undefined | null | Promise<Uint8Array | Blob | undefined | null>;

/** One chunk the server did not receive. */
export interface MissingChunk {
  channel: Channel;
  seq: number;
}

export interface FinalizeOptions {
  /** How many chunks you sent on each channel, so the server can spot gaps. */
  totalChunks?: TotalChunks;
  /**
   * Where to get a missing chunk again. When the server reports missing chunks, each one is
   * re-sent once from here and the item is finalized again. Without it, missing chunks fail
   * at once with a ValidationError (code `MISSING_CHUNKS`).
   */
  resend?: ResendSource;
  /** Wait for the finished result. Default true. */
  wait?: boolean;
  poll?: PollOptions;
}

export interface EvidenceOptions {
  /** `json` (default) or `pdf`. */
  format?: 'json' | 'pdf';
  /** Wait up to this many seconds (0 to 120) on the server for the second pass. */
  waitSeconds?: number;
  signal?: AbortSignal;
}

/** Normalizes chunk counts to the wire shape `{ "<channel>": count }`. */
export function perChannel(total: TotalChunks): Record<string, number> {
  if (typeof total === 'number') return { '0': total };
  if (Array.isArray(total)) {
    const out: Record<string, number> = {};
    (total as ReadonlyArray<number>).forEach((n, ch) => (out[String(ch)] = n));
    return out;
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(total)) if (typeof v === 'number') out[k] = v;
  return out;
}

/**
 * The wire form of `totalChunks`: a bare number for one channel, `{ "0": n, "1": m }` for two.
 */
export function wireTotalChunks(total: TotalChunks): number | Record<string, number> {
  const map = perChannel(total);
  const keys = Object.keys(map);
  if (keys.length === 1 && keys[0] === '0') return map['0']!;
  return map;
}

function toChannel(v: unknown): Channel {
  return Number(v) === 1 ? 1 : 0;
}

/**
 * The missing chunks a finalize error reports (`missing: [{channel, seq}]`, else
 * `missingByChannel`, else `missingSeqs` on channel 0). Undefined when it is another error.
 */
export function missingChunksOf(err: unknown): MissingChunk[] | undefined {
  if (!(err instanceof ValidationError)) return undefined;
  const d = (err.details ?? {}) as Record<string, unknown>;
  const out: MissingChunk[] = [];
  if (Array.isArray(d['missing'])) {
    for (const m of d['missing'] as unknown[]) {
      if (!m || typeof m !== 'object') continue;
      const r = m as Record<string, unknown>;
      if (typeof r['seq'] === 'number') out.push({ channel: toChannel(r['channel']), seq: r['seq'] });
      else if (Array.isArray(r['seqs'])) {
        for (const q of r['seqs']) if (typeof q === 'number') out.push({ channel: toChannel(r['channel']), seq: q });
      }
    }
  } else if (d['missingByChannel'] && typeof d['missingByChannel'] === 'object') {
    for (const [ch, seqs] of Object.entries(d['missingByChannel'] as Record<string, unknown>)) {
      if (Array.isArray(seqs)) for (const q of seqs) if (typeof q === 'number') out.push({ channel: toChannel(ch), seq: q });
    }
  } else if (Array.isArray(d['missingSeqs'])) {
    for (const q of d['missingSeqs']) if (typeof q === 'number') out.push({ channel: 0, seq: q });
  }
  if (out.length === 0 && err.code !== 'MISSING_CHUNKS') return undefined;
  return out;
}

function missingChunksError(missing: MissingChunk[], cause: AutessaError, resent: boolean): ValidationError {
  const list = missing.map((m) => `channel ${m.channel} seq ${m.seq}`).join(', ');
  const lead = resent ? 'Chunks are still missing after sending them again' : 'The server is missing chunks';
  return new ValidationError({
    status: cause.status || 422,
    code: 'MISSING_CHUNKS',
    message: list ? `${lead}: ${list}.` : `${lead}.`,
    requestId: cause.requestId,
    details: { ...(cause.details ?? {}), missing },
    hint: resent
      ? 'Upload those chunks with appendChunk, then finalize again.'
      : 'Pass resend to finalize, or upload those chunks with appendChunk and finalize again.',
  });
}

/** 5 MB: the largest chunk the server accepts. */
export const MAX_CHUNK_BYTES = 5 * 1024 * 1024;

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'PURGED', 'EXPIRED']);

/** True once an item has finished (completed, failed, purged, or expired: a chunked item that was never finalized). */
export function isItemDone(item: Pick<RedactItem, 'status'>): boolean {
  return TERMINAL.has(String(item.status));
}

async function readPath(path: string): Promise<{ bytes: Uint8Array; name: string }> {
  const fs = (await import(/* webpackIgnore: true */ 'node:fs/promises')) as typeof import('node:fs/promises');
  const bytes = new Uint8Array(await fs.readFile(path));
  const name = path.split(/[\\/]/).pop() || 'recording.wav';
  return { bytes, name };
}

/** How long a blocking redact call may take. */
const REDACT_TIMEOUT_MS = 900_000;

/**
 * SecurePass redaction for call recordings. Redaction always runs on the full audio:
 * send a whole file, a batch job, or upload a live call in chunks and finalize it.
 *
 *   const redact = new Redact();
 *   const item = await redact.redactFile('call.wav');
 *   console.log(item.redactions);
 */
export class Redact {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'redact');
  }

  /**
   * Redacts one recording from a file path (Node), bytes, or a Blob. Waits for the result by default.
   */
  async redactFile(source: string | Uint8Array | Blob, options: RedactOptions = {}): Promise<RedactItem> {
    const { filename, wait = true, poll, signal, ...rest } = options;
    let blob: Blob;
    let name = filename;
    if (typeof source === 'string') {
      const f = await readPath(source);
      blob = new Blob([f.bytes as BlobPart]);
      name = name ?? f.name;
    } else if (source instanceof Blob) {
      blob = source;
    } else {
      blob = new Blob([source as BlobPart]);
    }
    const form = new FormData();
    form.append('file', blob, name ?? 'recording.wav');
    const opts = rest;
    if (Object.keys(opts).length > 0) {
      form.append('options', JSON.stringify(opts));
    }
    const item = await this.client.request<RedactItem>({
      method: 'POST',
      path: '/clients/call-redaction/redact',
      rawBody: form,
      // The server holds this call while it redacts, so the client's default timeout is too short.
      timeoutMs: REDACT_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    return wait && item.itemId && !isItemDone(item) ? this.waitForItem(item.itemId, poll) : item;
  }

  /** Redacts a recording the service fetches itself (`audioUrl`, `uploadId` or `s3Uri`). */
  async redact(req: RedactRequestInput, options: { wait?: boolean; poll?: PollOptions } = {}): Promise<RedactItem> {
    const item = await this.client.request<RedactItem>({ method: 'POST', path: '/clients/call-redaction/redact', body: req, timeoutMs: REDACT_TIMEOUT_MS });
    return (options.wait ?? true) && item.itemId && !isItemDone(item) ? this.waitForItem(item.itemId, options.poll) : item;
  }

  /** Starts a batch job over many recordings. */
  submitJob(req: SubmitJobRequest): Promise<RedactSubmitJobResponse> {
    return this.client.post<RedactSubmitJobResponse>('/clients/call-redaction/jobs', req);
  }

  getJob(jobId: string): Promise<RedactJob> {
    return this.client.get<RedactJob>(`/clients/call-redaction/jobs/${encodeURIComponent(jobId)}`);
  }

  /** Every job, newest first, across pages. */
  listJobs(options: { limit?: number } = {}): Paginator<RedactJob> {
    return this.client.paginate<RedactJob>(
      { method: 'GET', path: '/clients/call-redaction/jobs', query: { limit: options.limit } },
      { kind: 'after', itemsKey: 'jobs' },
    );
  }

  /** Every item in a job, across pages. */
  listJobItems(jobId: string, options: { status?: string; limit?: number; needsReview?: boolean } = {}): Paginator<RedactItem> {
    return this.client.paginate<RedactItem>(
      { method: 'GET', path: `/clients/call-redaction/jobs/${encodeURIComponent(jobId)}/items`, query: { ...options } },
      { kind: 'after', itemsKey: 'items' },
    );
  }

  /** Requeues the failed items of a job. */
  retryFailed(jobId: string): Promise<{ jobId?: string; retried?: number }> {
    return this.client.post(`/clients/call-redaction/jobs/${encodeURIComponent(jobId)}/retry-failed`);
  }

  /** Polls a job until it completes. */
  waitForJob(jobId: string, poll?: PollOptions): Promise<RedactJob> {
    return pollUntil(() => this.getJob(jobId), (j) => j.status === 'COMPLETED', poll, `redaction job ${jobId}`);
  }

  getItem(itemId: string): Promise<RedactItem> {
    return this.client.get<RedactItem>(`/clients/call-redaction/items/${encodeURIComponent(itemId)}`);
  }

  getItemByExternalId(externalId: string): Promise<RedactItem> {
    return this.client.get<RedactItem>('/clients/call-redaction/items', { externalId });
  }

  /** Deletes an item's audio and transcript now (purge). */
  deleteItem(itemId: string, options: { waitSeconds?: number } = {}): Promise<RedactDeleteItemResponse> {
    return this.client.delete<RedactDeleteItemResponse>(`/clients/call-redaction/items/${encodeURIComponent(itemId)}`, {
      waitSeconds: options.waitSeconds,
    });
  }

  /**
   * Signed audit evidence for a redacted item: what was redacted by type and time span (never
   * the values), the second-pass verification, model and rule versions, and an HMAC signature.
   * Suitable as PCI DSS or HIPAA audit evidence.
   *
   * The second pass runs on the first request, so the answer may come back with
   * `status: 'VERIFYING'` (HTTP 202). That is not an error: ask again, or pass `waitSeconds`
   * (0 to 120) to wait on the server. `format: 'pdf'` returns the PDF bytes once ready (with
   * the signed JSON attached inside it), or the JSON document while it is still verifying.
   */
  getEvidence(itemId: string, options?: EvidenceOptions & { format?: 'json' }): Promise<RedactEvidence>;
  getEvidence(itemId: string, options: EvidenceOptions & { format: 'pdf' }): Promise<Uint8Array | RedactEvidence>;
  getEvidence(itemId: string, options: EvidenceOptions = {}): Promise<RedactEvidence | Uint8Array> {
    const pdf = options.format === 'pdf';
    return this.client.request<RedactEvidence | Uint8Array>({
      method: 'GET',
      path: `/clients/call-redaction/items/${encodeURIComponent(itemId)}/evidence`,
      query: { format: pdf ? 'pdf' : undefined, waitSeconds: options.waitSeconds },
      ...(pdf ? { responseType: 'auto' as const } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  /** Polls `getEvidence` until the second pass finishes (status other than `VERIFYING`). */
  waitForEvidence(itemId: string, poll?: PollOptions): Promise<RedactEvidence> {
    return pollUntil(
      () => this.getEvidence(itemId),
      (e) => e.status !== 'VERIFYING',
      poll,
      `redaction evidence ${itemId}`,
    );
  }

  /** Checks an evidence document's signature with the server: `{valid}` is true when it is untouched. */
  verifyEvidence(evidence: RedactEvidence): Promise<RedactEvidenceVerification> {
    return this.client.post<RedactEvidenceVerification>('/clients/call-redaction/evidence/verify', evidence);
  }

  /**
   * Polls an item until it completes, fails, is purged or expires. A chunked item goes `QUEUED`, `ASSEMBLING`, then through the
   * normal statuses; if it can't be assembled it ends `FAILED` with `errorCode` and `error`.
   */
  waitForItem(itemId: string, poll?: PollOptions): Promise<RedactItem> {
    return pollUntil(() => this.getItem(itemId), isItemDone, poll, `redaction item ${itemId}`);
  }

  // ---- Chunked upload (full-audio redaction; chunks are only how the audio gets there) ----

  /** Opens an item that receives audio in chunks. */
  createItem(req: CreateItemRequest): Promise<RedactCreateItemResponse> {
    return this.client.post<RedactCreateItemResponse>('/clients/call-redaction/items', req);
  }

  /**
   * Uploads one chunk of raw audio (at most 5 MB). Safe to retry: the server keeps one copy
   * per (seq, channel). `seq` starts at 0 and counts up per channel.
   */
  appendChunk(itemId: string, seq: number, channel: Channel, bytes: Uint8Array | Blob): Promise<RedactAppendChunkResponse> {
    const size = bytes instanceof Blob ? bytes.size : bytes.byteLength;
    if (size > MAX_CHUNK_BYTES) {
      throw new AutessaError({
        status: 0,
        code: 'chunk_too_large',
        message: `Chunk is ${size} bytes; the limit is ${MAX_CHUNK_BYTES} (5 MB). Split it into smaller chunks.`,
      });
    }
    if (!Number.isInteger(seq) || seq < 0) {
      throw new AutessaError({ status: 0, code: 'bad_seq', message: 'seq must be a whole number starting at 0.' });
    }
    return this.client.request<RedactAppendChunkResponse>({
      method: 'PUT',
      path: `/clients/call-redaction/items/${encodeURIComponent(itemId)}/chunks/${seq}`,
      query: { channel },
      rawBody: bytes as BodyInit,
      contentType: 'application/octet-stream',
    });
  }

  /**
   * Closes the item and starts redaction on the full audio. By default waits and returns the
   * finished item (redacted audio links, transcript, redactions).
   *
   * `totalChunks` goes out as a bare number for one channel and per channel (`{"0": n, "1": m}`)
   * for two. When the server reports missing chunks, each one is re-sent once from `resend` and
   * the item is finalized again; chunks still missing (or no `resend`) raise a ValidationError
   * with code `MISSING_CHUNKS` that names each missing channel and seq.
   */
  finalize(itemId: string, options?: FinalizeOptions & { wait?: true }): Promise<RedactItem>;
  finalize(itemId: string, options: FinalizeOptions & { wait: false }): Promise<RedactFinalizeResponse>;
  async finalize(itemId: string, options: FinalizeOptions = {}): Promise<RedactItem | RedactFinalizeResponse> {
    const path = `/clients/call-redaction/items/${encodeURIComponent(itemId)}/finalize`;
    const body = options.totalChunks !== undefined ? { totalChunks: wireTotalChunks(options.totalChunks) } : {};
    let res: RedactFinalizeResponse;
    try {
      res = await this.client.post<RedactFinalizeResponse>(path, body);
    } catch (err) {
      const missing = missingChunksOf(err);
      if (!missing) throw err;
      if (!options.resend) throw missingChunksError(missing, err as AutessaError, false);
      const unavailable: MissingChunk[] = [];
      for (const m of missing) {
        const bytes = await options.resend(m.channel, m.seq);
        if (bytes == null) unavailable.push(m);
        else await this.appendChunk(itemId, m.seq, m.channel, bytes);
      }
      if (unavailable.length) throw missingChunksError(unavailable, err as AutessaError, true);
      try {
        res = await this.client.post<RedactFinalizeResponse>(path, body);
      } catch (again) {
        const still = missingChunksOf(again);
        if (still) throw missingChunksError(still, again as AutessaError, true);
        throw again;
      }
    }
    if (options.wait === false) return res;
    return this.waitForItem(itemId, options.poll);
  }

  /**
   * A streaming uploader: write audio as it arrives and it is sent in chunks of `chunkBytes`,
   * so long calls are never held in memory. Call `finish()` to finalize and get the result.
   *
   *   const up = await redact.createUploader({ format: 'pcm16', sampleRateHz: 16000, channels: 2 });
   *   up.write(0, callerBytes); up.write(1, agentBytes);
   *   const item = await up.finish();
   *
   * A chunk whose upload fails for a passing reason (network, timeout, 429 or 5xx after the
   * retries) is kept, and only that chunk, so `finish()` can send it again when the server
   * reports it missing. Give `resend` to cover anything else (for example, read it back from
   * your own recording).
   */
  async createUploader(req: CreateItemRequest, options: UploaderOptions = {}): Promise<ChunkUploader> {
    const created = await this.createItem(req);
    if (!created.itemId) {
      throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return an itemId.' });
    }
    return new ChunkUploader(this, created.itemId, Number(req.channels ?? 1), options.chunkBytes ?? 256 * 1024, options.resend);
  }

  // ---- Review queue ----

  /** Items waiting for a person to review, across pages. */
  listReviewQueue(options: { limit?: number } = {}): Paginator<RedactItem> {
    return this.client.paginate<RedactItem>(
      { method: 'GET', path: '/clients/call-redaction/review', query: { limit: options.limit } },
      { kind: 'after', itemsKey: 'items' },
    );
  }

  getReviewMedia(itemId: string): Promise<RedactReviewMedia> {
    return this.client.get<RedactReviewMedia>(`/clients/call-redaction/items/${encodeURIComponent(itemId)}/review-media`);
  }

  submitReview(itemId: string, review: RedactReviewRequest): Promise<RedactItem> {
    return this.client.post<RedactItem>(`/clients/call-redaction/items/${encodeURIComponent(itemId)}/review`, review);
  }

  // ---- Uploads and bucket access ----

  /** Gets presigned upload URLs for recordings you will redact by `uploadId`. */
  createUploads(req: RedactUploadsRequest): Promise<RedactUploadsResponse> {
    return this.client.post<RedactUploadsResponse>('/clients/call-redaction/uploads', req);
  }

  /** The IAM trust and permissions policy to let the service read your bucket. */
  getBucketAccess(): Promise<RedactBucketAccess> {
    return this.client.get<RedactBucketAccess>('/clients/call-redaction/bucket-access');
  }
}

export interface UploaderOptions {
  /** Chunk size in bytes (at most 5 MB). Default 256 KB. */
  chunkBytes?: number;
  /** Where to get a chunk again that the uploader no longer holds (see `FinalizeOptions.resend`). */
  resend?: ResendSource;
}

/** True for failures worth sending the chunk again later: no response, timeout, 429 or 5xx. */
function isPassingFailure(err: unknown): boolean {
  if (!(err instanceof AutessaError)) return true;
  return err.status === 0 || err.status === 429 || err.status >= 500;
}

/**
 * Buffers audio per channel and uploads fixed-size chunks in order. Sent chunks are not kept;
 * only a chunk whose upload failed is held, until `finish()` sends it again.
 */
export class ChunkUploader {
  private readonly buffers: Uint8Array[][];
  private readonly buffered: number[];
  private readonly seqs: number[];
  /** Chunks whose upload failed for a passing reason, kept to send again, keyed `channel:seq`. */
  private readonly unsent = new Map<string, Uint8Array>();
  private queue: Promise<unknown> = Promise.resolve();
  private failure: unknown;
  private closed = false;

  constructor(
    private readonly redact: Redact,
    readonly itemId: string,
    readonly channels: number,
    readonly chunkBytes: number,
    private readonly resendSource?: ResendSource,
  ) {
    if (chunkBytes <= 0 || chunkBytes > MAX_CHUNK_BYTES) {
      throw new AutessaError({ status: 0, code: 'bad_chunk_size', message: `chunkBytes must be between 1 and ${MAX_CHUNK_BYTES}.` });
    }
    this.buffers = Array.from({ length: channels }, () => []);
    this.buffered = Array.from({ length: channels }, () => 0);
    this.seqs = Array.from({ length: channels }, () => 0);
  }

  /** Chunks sent so far, per channel. */
  get chunksSent(): readonly number[] {
    return [...this.seqs];
  }

  /** Chunks that failed to upload and are held to send again. */
  get pendingResend(): MissingChunk[] {
    return [...this.unsent.keys()].map((k) => {
      const [ch, seq] = k.split(':');
      return { channel: toChannel(ch), seq: Number(seq) };
    });
  }

  /** Adds audio for a channel. Full chunks are uploaded in the background, in order. */
  write(channel: Channel, bytes: Uint8Array): void {
    if (this.closed) throw new AutessaError({ status: 0, code: 'uploader_closed', message: 'This uploader is finished.' });
    if (channel >= this.channels) {
      throw new AutessaError({ status: 0, code: 'bad_channel', message: `Channel ${channel} does not exist (item has ${this.channels}).` });
    }
    this.buffers[channel]!.push(bytes);
    this.buffered[channel]! += bytes.byteLength;
    while (this.buffered[channel]! >= this.chunkBytes) this.flushChannel(channel, this.chunkBytes);
  }

  /** Waits for every chunk queued so far. Throws the first upload error. */
  async flush(): Promise<void> {
    await this.queue;
    if (this.failure) throw this.failure;
  }

  /** Uploads what is left, finalizes, and (by default) waits for the redacted result. */
  async finish(options: { wait?: boolean; poll?: PollOptions } = {}): Promise<RedactItem> {
    this.closed = true;
    for (let ch = 0; ch < this.channels; ch++) {
      if (this.buffered[ch]! > 0) this.flushChannel(ch as Channel, this.buffered[ch]!);
    }
    await this.flush();
    const totalChunks = perChannel(this.seqs);
    const resend: ResendSource = async (channel, seq) => {
      const held = this.unsent.get(`${channel}:${seq}`);
      if (held) return held;
      return this.resendSource ? this.resendSource(channel, seq) : undefined;
    };
    let item: RedactItem;
    if (options.wait === false) {
      await this.redact.finalize(this.itemId, { totalChunks, resend, wait: false });
      item = await this.redact.getItem(this.itemId);
    } else {
      item = await this.redact.finalize(this.itemId, { totalChunks, resend, ...(options.poll ? { poll: options.poll } : {}) });
    }
    this.unsent.clear();
    return item;
  }

  private flushChannel(channel: number, size: number): void {
    const parts = this.buffers[channel]!;
    const out = new Uint8Array(size);
    let off = 0;
    while (off < size) {
      const head = parts[0]!;
      const take = Math.min(head.byteLength, size - off);
      out.set(head.subarray(0, take), off);
      off += take;
      if (take === head.byteLength) parts.shift();
      else parts[0] = head.subarray(take);
    }
    this.buffered[channel]! -= size;
    const seq = this.seqs[channel]!;
    this.seqs[channel] = seq + 1;
    this.queue = this.queue.then(async () => {
      if (this.failure) return;
      try {
        await this.redact.appendChunk(this.itemId, seq, channel as Channel, out);
      } catch (err) {
        // A passing failure: hold only this chunk so finish() can resend it if it is reported missing.
        if (isPassingFailure(err)) this.unsent.set(`${channel}:${seq}`, out);
        else this.failure = err;
      }
    });
  }
}
