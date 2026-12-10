import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutessaClient, NotFoundError, ValidationError } from '@autessa/core';
import { Redact, MAX_CHUNK_BYTES, isItemDone, wireTotalChunks } from '../src/index';
import { mockFetch, noSleep, TEST_KEY, type RecordedCall } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Redact(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
const fast = { intervalMs: 1, sleep: noSleep };

const done = { itemId: 'itm_1', status: 'COMPLETED', redactions: [{ type: 'CARD_NUMBER', startMs: 1200, endMs: 4800, channel: 0 }] };

describe('Redact: files and jobs', () => {
  it('redactFile uploads a path as multipart with options and waits for completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'autessa-redact-'));
    const file = join(dir, 'call.wav');
    writeFileSync(file, new Uint8Array([82, 73, 70, 70]));
    const mock = mockFetch([
      { status: 202, json: { itemId: 'itm_1', status: 'QUEUED' } },
      { json: { itemId: 'itm_1', status: 'TRANSCRIBING' } },
      { json: done },
    ]);
    const item = await make(mock).redactFile(file, { types: ['CARD_NUMBER', 'SSN'], externalId: 'call-42', poll: fast });
    expect(item.status).toBe('COMPLETED');
    const form = mock.calls[0]!.rawBody as FormData;
    expect((form.get('file') as File).name).toBe('call.wav');
    expect(JSON.parse(form.get('options') as string)).toEqual({ types: ['CARD_NUMBER', 'SSN'], externalId: 'call-42' });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/call-redaction/items/itm_1');
  });

  it('redactFile with bytes and wait:false returns the first answer', async () => {
    const mock = mockFetch([{ status: 202, json: { itemId: 'itm_2', status: 'QUEUED' } }]);
    const item = await make(mock).redactFile(new Uint8Array([1]), { wait: false });
    expect(item.status).toBe('QUEUED');
    expect((mock.calls[0]!.rawBody as FormData).get('options')).toBeNull();
  });

  it('redact by URL', async () => {
    const mock = mockFetch([{ json: done }]);
    await make(mock).redact({ audioUrl: 'https://example.test/call.wav', waitSeconds: 30 });
    expect(mock.calls[0]!.body).toEqual({ audioUrl: 'https://example.test/call.wav', waitSeconds: 30 });
  });

  it('submits, reads, lists, retries and waits for jobs', async () => {
    const mock = mockFetch([
      { status: 202, json: { jobId: 'job_1', itemCount: 2 } },
      { json: { jobId: 'job_1', status: 'RUNNING' } },
      { json: { jobs: [{ jobId: 'job_1' }], next: 'n1' } },
      { json: { jobs: [{ jobId: 'job_0' }], next: null } },
      { json: { items: [{ itemId: 'a' }], next: null } },
      { status: 202, json: { jobId: 'job_1', retried: 1 } },
      { json: { jobId: 'job_1', status: 'RUNNING' } },
      { json: { jobId: 'job_1', status: 'COMPLETED' } },
    ]);
    const r = make(mock);
    expect((await r.submitJob({ items: [{ audioUrl: 'https://example.test/1.wav' }] })).jobId).toBe('job_1');
    expect((await r.getJob('job_1')).status).toBe('RUNNING');
    expect((await r.listJobs({ limit: 1 }).toArray()).map((j) => j.jobId)).toEqual(['job_1', 'job_0']);
    expect(mock.calls[3]!.url.searchParams.get('after')).toBe('n1');
    expect(await r.listJobItems('job_1', { needsReview: true }).toArray()).toHaveLength(1);
    expect(mock.calls[4]!.url.searchParams.get('needsReview')).toBe('true');
    expect((await r.retryFailed('job_1')).retried).toBe(1);
    expect((await r.waitForJob('job_1', fast)).status).toBe('COMPLETED');
  });

  it('items: by id, by external id, delete', async () => {
    const mock = mockFetch([
      { json: done },
      { json: done },
      { json: { itemId: 'itm_1', status: 'PURGED', deletedObjects: 3 } },
      { status: 404, json: { errorCode: 'NOT_FOUND', errorMessage: 'No item with that externalId' } },
    ]);
    const r = make(mock);
    await r.getItem('itm_1');
    await r.getItemByExternalId('call-42');
    expect(mock.calls[1]!.url.searchParams.get('externalId')).toBe('call-42');
    expect((await r.deleteItem('itm_1', { waitSeconds: 5 })).status).toBe('PURGED');
    expect(mock.calls[2]!.method).toBe('DELETE');
    await expect(r.getItemByExternalId('nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('review queue, review media, submit review, uploads and bucket access', async () => {
    const mock = mockFetch([
      { json: { items: [{ itemId: 'r1' }], next: null, waiting: 1 } },
      { json: { itemId: 'r1', redactedAudioUrl: 'https://example.test/r1.wav' } },
      { json: { itemId: 'r1', status: 'COMPLETED' } },
      { json: { uploads: [{ externalId: 'a', uploadId: 'up1', uploadUrl: 'https://example.test/put' }], uploadMethod: 'PUT' } },
      { json: { externalId: 'ext', trustPolicy: {} } },
    ]);
    const r = make(mock);
    expect(await r.listReviewQueue().toArray()).toHaveLength(1);
    await r.getReviewMedia('r1');
    await r.submitReview('r1', { decision: 'REDACTED_MORE', ranges: [{ startMs: 10, endMs: 20, channel: 0 }] });
    expect(mock.calls[2]!.body).toMatchObject({ decision: 'REDACTED_MORE' });
    expect((await r.createUploads({ files: [{ externalId: 'a', filename: 'a.wav' }] })).uploads).toHaveLength(1);
    expect((await r.getBucketAccess()).externalId).toBe('ext');
  });

  it('getEvidence returns the signed evidence document; 202 VERIFYING is not an error', async () => {
    const signed = {
      status: 'READY',
      itemId: 'itm_1',
      redactionsByType: { CARD_NUMBER: { count: 1, totalMs: 900 } },
      verification: { passed: true },
      signature: { algorithm: 'HMAC-SHA256', keyVersion: 1, value: 'abc' },
    };
    const mock = mockFetch([
      { status: 202, json: { status: 'VERIFYING', itemId: 'itm_1' } },
      { json: signed },
      { json: { valid: true, itemId: 'itm_1' } },
    ]);
    const r = make(mock);
    expect((await r.getEvidence('itm_1', { waitSeconds: 0 })).status).toBe('VERIFYING');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/call-redaction/items/itm_1/evidence');
    expect(mock.calls[0]!.url.searchParams.get('waitSeconds')).toBe('0');
    const ev = await r.getEvidence('itm_1');
    expect(ev.signature?.value).toBe('abc');
    expect(await r.verifyEvidence(ev)).toEqual({ valid: true, itemId: 'itm_1' });
    expect(mock.calls[2]!.url.pathname).toBe('/clients/call-redaction/evidence/verify');
    expect(mock.calls[2]!.body).toEqual(signed);
  });

  it('getEvidence format pdf returns bytes, or the JSON while verifying', async () => {
    const mock = mockFetch([
      { status: 202, json: { status: 'VERIFYING' } },
      { status: 200, bytes: new Uint8Array([37, 80, 68, 70]), headers: { 'content-type': 'application/pdf' } },
    ]);
    const r = make(mock);
    expect(await r.getEvidence('itm_1', { format: 'pdf' })).toEqual({ status: 'VERIFYING' });
    const pdf = await r.getEvidence('itm_1', { format: 'pdf' });
    expect(pdf).toBeInstanceOf(Uint8Array);
    expect(Array.from(pdf as Uint8Array)).toEqual([37, 80, 68, 70]);
    expect(mock.calls[1]!.url.searchParams.get('format')).toBe('pdf');
  });

  it('types is sent as types', async () => {
    const mock = mockFetch([{ json: { itemId: 'i', status: 'RECEIVING' } }, { json: { jobId: 'j' } }]);
    const r = make(mock);
    await r.createItem({ format: 'pcm16', sampleRateHz: 8000, channels: 1, types: ['SSN'] });
    expect(mock.calls[0]!.body).toEqual({ format: 'pcm16', sampleRateHz: 8000, channels: 1, types: ['SSN'] });
    await r.submitJob({ manifestUrl: 'https://example.test/m.jsonl', types: ['CARD_NUMBER'] });
    expect(mock.calls[1]!.body).toEqual({ manifestUrl: 'https://example.test/m.jsonl', types: ['CARD_NUMBER'] });
  });

  it('isItemDone', () => {
    expect(isItemDone({ status: 'COMPLETED' })).toBe(true);
    expect(isItemDone({ status: 'FAILED' })).toBe(true);
    expect(isItemDone({ status: 'RECEIVING' })).toBe(false);
  });
});

describe('Redact: chunked items', () => {
  it('createItem, appendChunk (raw PUT per seq and channel) and finalize waiting for the result', async () => {
    const mock = mockFetch([
      { json: { itemId: 'itm_c', status: 'RECEIVING' } },
      { json: { itemId: 'itm_c', seq: 0, channel: 1, bytes: 3 } },
      { json: { itemId: 'itm_c', status: 'QUEUED' } },
      { json: { itemId: 'itm_c', status: 'TRANSCRIBING' } },
      { json: { ...done, itemId: 'itm_c' } },
    ]);
    const r = make(mock);
    const { itemId } = await r.createItem({ format: 'mulaw', sampleRateHz: 8000, channels: 2, externalId: 'call-7', language: 'es' });
    expect(mock.calls[0]!.body).toEqual({ format: 'mulaw', sampleRateHz: 8000, channels: 2, externalId: 'call-7', language: 'es' });
    await r.appendChunk(itemId!, 0, 1, new Uint8Array([1, 2, 3]));
    const put = mock.calls[1]!;
    expect(put.method).toBe('PUT');
    expect(put.url.pathname).toBe('/clients/call-redaction/items/itm_c/chunks/0');
    expect(put.url.searchParams.get('channel')).toBe('1');
    expect(put.headers['content-type']).toBe('application/octet-stream');
    expect(put.headers['idempotency-key']).toBeUndefined();
    const item = await r.finalize(itemId!, { totalChunks: 1, poll: fast });
    expect(mock.calls[2]!.body).toEqual({ totalChunks: 1 });
    expect(item.redactions).toHaveLength(1);
  });

  it('retries a chunk PUT on 503 (idempotent per seq and channel)', async () => {
    const mock = mockFetch([{ status: 503 }, { json: { seq: 3 } }]);
    await make(mock).appendChunk('itm', 3, 0, new Uint8Array([1]));
    expect(mock.calls).toHaveLength(2);
  });

  it('rejects chunks over 5 MB and bad seqs before sending', async () => {
    const r = make(mockFetch([]));
    expect(() => r.appendChunk('itm', 0, 0, new Uint8Array(MAX_CHUNK_BYTES + 1))).toThrow(/5 MB/);
    expect(() => r.appendChunk('itm', -1, 0, new Uint8Array(1))).toThrow(/seq/);
  });

  it('finalize with gaps and no resend raises ValidationError naming each missing chunk', async () => {
    const mock = mockFetch([{ status: 422, json: { error: { code: 'MISSING_CHUNKS', message: 'Missing chunks', details: { missing: [{ channel: 0, seqs: [2] }] } } } }]);
    const err: any = await make(mock).finalize('itm', { wait: false }).catch((e: any) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.code).toBe('MISSING_CHUNKS');
    expect(err.details.missing).toEqual([{ channel: 0, seq: 2 }]);
    expect(err.message).toContain('channel 0 seq 2');
    expect(mock.calls).toHaveLength(1);
  });

  it('totalChunks is a bare number for mono and per channel for stereo', async () => {
    expect(wireTotalChunks(7)).toBe(7);
    expect(wireTotalChunks([7])).toBe(7);
    expect(wireTotalChunks({ '0': 7 })).toBe(7);
    expect(wireTotalChunks([42, 40])).toEqual({ '0': 42, '1': 40 });
    expect(wireTotalChunks({ '0': 42, '1': 40 })).toEqual({ '0': 42, '1': 40 });
    const mock = mockFetch([{ json: { status: 'QUEUED' } }]);
    await make(mock).finalize('itm', { totalChunks: [3, 2], wait: false });
    expect(mock.calls[0]!.body).toEqual({ totalChunks: { '0': 3, '1': 2 } });
  });

  const missing422 = (missing: Array<{ channel: number; seq: number }>) => ({
    status: 422,
    json: {
      errorCode: 'MISSING_CHUNKS',
      errorMessage: 'Chunks are missing.',
      missing,
      missingByChannel: Object.fromEntries([0, 1].map((ch) => [String(ch), missing.filter((m) => m.channel === ch).map((m) => m.seq)])),
      missingSeqs: missing.map((m) => m.seq),
    },
  });

  it('on 422 MISSING_CHUNKS re-sends each missing chunk once from resend, then finalizes again', async () => {
    const mock = mockFetch([
      missing422([{ channel: 0, seq: 1 }, { channel: 1, seq: 0 }]),
      { json: { seq: 1 } },
      { json: { seq: 0 } },
      { json: { status: 'QUEUED' } },
    ]);
    const asked: string[] = [];
    const res = await make(mock).finalize('itm', {
      totalChunks: { '0': 2, '1': 1 },
      wait: false,
      resend: async (channel, seq) => {
        asked.push(`${channel}:${seq}`);
        return new Uint8Array([channel, seq]);
      },
    });
    expect(res.status).toBe('QUEUED');
    expect(asked).toEqual(['0:1', '1:0']);
    const puts = mock.calls.filter((c) => c.method === 'PUT').map((c) => `${c.url.pathname.split('/').pop()}@${c.url.searchParams.get('channel')}`);
    expect(puts).toEqual(['1@0', '0@1']);
    expect(mock.calls.filter((c) => c.url.pathname.endsWith('/finalize'))).toHaveLength(2);
  });

  it('chunks still missing after one resend raise ValidationError MISSING_CHUNKS naming each channel and seq', async () => {
    const mock = mockFetch([
      missing422([{ channel: 1, seq: 4 }]),
      { json: { seq: 4 } },
      missing422([{ channel: 1, seq: 4 }]),
    ]);
    const err: any = await make(mock)
      .finalize('itm', { totalChunks: [5, 5], wait: false, resend: () => new Uint8Array([9]) })
      .catch((e: any) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.code).toBe('MISSING_CHUNKS');
    expect(err.message).toContain('channel 1 seq 4');
    expect(err.details.missing).toEqual([{ channel: 1, seq: 4 }]);
    expect(mock.calls.filter((c) => c.url.pathname.endsWith('/finalize'))).toHaveLength(2);
  });

  it('reads missingByChannel when missing is absent', async () => {
    const mock = mockFetch([{ status: 422, json: { errorCode: 'MISSING_CHUNKS', errorMessage: 'gap', missingByChannel: { '1': [3] } } }]);
    const err: any = await make(mock).finalize('itm', { wait: false }).catch((e: any) => e);
    expect(err.details.missing).toEqual([{ channel: 1, seq: 3 }]);
  });

  it('uploader holds a chunk that failed to upload and re-sends it when finalize reports it missing', async () => {
    let failFirst = true;
    const puts: string[] = [];
    let finalizes = 0;
    const mock = mockFetch((call) => {
      if (call.method === 'PUT') {
        const id = `${call.url.pathname.split('/').pop()}@${call.url.searchParams.get('channel')}`;
        if (id === '0@0' && failFirst) return { error: new TypeError('fetch failed') };
        puts.push(id);
        return { json: { ok: true } };
      }
      if (call.url.pathname.endsWith('/items')) return { json: { itemId: 'itm_r', status: 'RECEIVING' } };
      if (call.url.pathname.endsWith('/finalize')) {
        finalizes++;
        failFirst = false;
        return finalizes === 1 ? missing422([{ channel: 0, seq: 0 }]) : { json: { status: 'QUEUED' } };
      }
      return { json: { ...done, itemId: 'itm_r' } };
    });
    const up = await make(mock).createUploader({ format: 'mulaw', sampleRateHz: 8000, channels: 1 }, { chunkBytes: 2 });
    up.write(0, new Uint8Array([1, 2, 3, 4]));
    await up.flush();
    expect(up.pendingResend).toEqual([{ channel: 0, seq: 0 }]);
    const item = await up.finish({ poll: fast });
    expect(item.status).toBe('COMPLETED');
    expect(puts).toEqual(['1@0', '0@0']);
    expect(up.pendingResend).toEqual([]);
    const fin = mock.calls.find((c) => c.url.pathname.endsWith('/finalize'))!;
    expect(fin.body).toEqual({ totalChunks: 2 });
  });

  it('finalize wait:false returns the QUEUED answer', async () => {
    const mock = mockFetch([{ json: { itemId: 'itm', status: 'QUEUED' } }]);
    expect((await make(mock).finalize('itm', { wait: false })).status).toBe('QUEUED');
  });

  it('createUploader splits audio into fixed-size chunks per channel, in order, then finalizes', async () => {
    const puts: RecordedCall[] = [];
    const mock = mockFetch((call) => {
      if (call.method === 'PUT') {
        puts.push(call);
        return { json: { ok: true } };
      }
      if (call.url.pathname.endsWith('/items')) return { json: { itemId: 'itm_u', status: 'RECEIVING' } };
      if (call.url.pathname.endsWith('/finalize')) return { json: { status: 'QUEUED' } };
      return { json: { ...done, itemId: 'itm_u' } };
    });
    const r = make(mock);
    const up = await r.createUploader({ format: 'pcm16', sampleRateHz: 16000, channels: 2 }, { chunkBytes: 4 });
    up.write(0, new Uint8Array([1, 2, 3]));
    up.write(0, new Uint8Array([4, 5, 6, 7, 8, 9]));
    up.write(1, new Uint8Array([10, 11, 12, 13]));
    await up.flush();
    expect(up.chunksSent).toEqual([2, 1]);
    const item = await up.finish({ poll: fast });
    expect(item.status).toBe('COMPLETED');
    const summary = puts.map((p) => `${p.url.pathname.split('/').pop()}@${p.url.searchParams.get('channel')}:${Array.from(new Uint8Array((p.rawBody as Uint8Array))).join(',')}`);
    expect(summary).toEqual(['0@0:1,2,3,4', '1@0:5,6,7,8', '0@1:10,11,12,13', '2@0:9']);
    const fin = mock.calls.find((c) => c.url.pathname.endsWith('/finalize'))!;
    expect(fin.body).toEqual({ totalChunks: { '0': 3, '1': 1 } });
    expect(() => up.write(0, new Uint8Array([1]))).toThrow(/finished/);
  });

  it('uploader surfaces the first chunk failure', async () => {
    const mock = mockFetch((call) => {
      if (call.method === 'PUT') return { status: 404, json: { errorCode: 'ITEM_NOT_FOUND', errorMessage: 'gone' } };
      return { json: { itemId: 'itm_x', status: 'RECEIVING' } };
    });
    const up = await make(mock).createUploader({ format: 'mulaw', sampleRateHz: 8000, channels: 1 }, { chunkBytes: 2 });
    up.write(0, new Uint8Array([1, 2, 3, 4]));
    await expect(up.flush()).rejects.toBeInstanceOf(NotFoundError);
    expect(() => up.write(1, new Uint8Array([1]))).toThrow(/Channel 1/);
  });
});

describe('Redact: finalize only queues', () => {
  it('waits through QUEUED and ASSEMBLING', async () => {
    const mock = mockFetch([
      { status: 202, json: { itemId: 'i', status: 'QUEUED' } },
      { json: { itemId: 'i', status: 'QUEUED', format: 'pcm16', channels: 2 } },
      { json: { itemId: 'i', status: 'ASSEMBLING', format: 'pcm16', channels: 2 } },
      { json: { ...done, itemId: 'i' } },
    ]);
    const item = await make(mock).finalize('i', { poll: fast });
    expect(item.status).toBe('COMPLETED');
    expect(mock.calls).toHaveLength(4);
  });

  it('returns QUEUED at once with wait: false', async () => {
    const mock = mockFetch([{ status: 202, json: { itemId: 'i', status: 'QUEUED' } }]);
    expect((await make(mock).finalize('i', { wait: false })).status).toBe('QUEUED');
    expect(mock.calls).toHaveLength(1);
  });

  it.each([
    ['FAILED', 'ASSEMBLY_FAILED'],
    ['EXPIRED', 'ABANDONED'],
  ])('stops on a chunked item that ended %s', async (status, errorCode) => {
    const mock = mockFetch([{ json: { itemId: 'i', status, errorCode, error: 'Why, in plain words.' } }]);
    const item = await make(mock).waitForItem('i', fast);
    expect(item).toMatchObject({ status, errorCode, error: 'Why, in plain words.' });
    expect(isItemDone(item)).toBe(true);
  });
});
