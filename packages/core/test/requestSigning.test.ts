import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { p256 } from '@noble/curves/nist.js';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
  AutessaClient,
  RequestSigningKey,
  generateRequestSigningKey,
  serializeSignatureParams,
  signatureBase,
  contentDigest,
  REQUEST_SIGNING_KEY_ENV,
} from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from './mockFetch';

/** autessa-identity vectors/v1.json, copied as is (see docs: update it with the spec). */
const VECTORS_PATH = new URL('./vectors/identity-v1.json', import.meta.url);
const VECTORS_SHA256 = 'd472ab54f8414691a61d865f635ccce48895af807fc65771c81d01716d928553';
const raw = readFileSync(VECTORS_PATH);
const vectors = JSON.parse(raw.toString('utf8')) as {
  labels: { suite: string; public_key: string; label: string }[];
  http_signatures: {
    id: string;
    method: string;
    authority: string;
    path: string;
    query: string;
    content_digest: string;
    session: string;
    signature_input: string;
    signature: string;
    trusted_keys: string[];
    signature_base: string | null;
    expect: { valid: boolean; mldsa?: string; error?: string };
  }[];
  http_signature_sequences: { steps: { signature_input: string; signature_base: string | null }[] }[];
  rfp: { body: string; content_digest: string }[];
};

const fromHex = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, 'hex'));
const b64 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'base64'));
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function paramsOf(member: string) {
  const m = /;created=(\d+);nonce="([^"]*)";keyid="([^"]*)"/.exec(member);
  if (!m) throw new Error(`no params in ${member}`);
  return { created: Number(m[1]), nonce: m[2]!, keyid: m[3]! };
}

function membersOf(header: string): { a: string; b: string | null } {
  const i = header.indexOf(', b=');
  return i < 0 ? { a: header.slice(2), b: null } : { a: header.slice(2, i), b: header.slice(i + 4) };
}

function verifyHalves(publicKey: Uint8Array, base: string, signature: string): { ecdsa: boolean; mldsa: boolean | null } {
  const sig = membersOf(signature);
  const ec = publicKey.subarray(0, 65);
  const pq = publicKey.subarray(65);
  const msg = utf8(base);
  const ecdsa = p256.verify(b64(sig.a.slice(1, -1)), msg, ec, { prehash: true, lowS: false, format: 'compact' });
  const mldsa = sig.b === null ? null : ml_dsa44.verify(b64(sig.b.slice(1, -1)), msg, pq);
  return { ecdsa, mldsa };
}

describe('request signing: cross-language vectors (autessa-identity v1)', () => {
  it('is the expected copy of vectors/v1.json', () => {
    expect(createHash('sha256').update(raw).digest('hex')).toBe(VECTORS_SHA256);
    expect(vectors.http_signatures.length).toBe(15);
  });

  it('builds every vector signature base byte for byte, and writes the params in the one v1 form', () => {
    const all = [...vectors.http_signatures, ...vectors.http_signature_sequences.flatMap((s) => s.steps as typeof vectors.http_signatures)];
    let checked = 0;
    for (const v of all) {
      const a = membersOf(v.signature_input).a;
      const params = paramsOf(a);
      if (v.signature_base === null) {
        // Not the v1 form (e.g. an extra parameter): we never write it.
        expect(serializeSignatureParams(params)).not.toBe(a);
        continue;
      }
      expect(serializeSignatureParams(params)).toBe(a);
      const base = signatureBase(
        { method: v.method, authority: v.authority, path: v.path, query: v.query, contentDigest: v.content_digest, session: v.session },
        params,
      );
      expect(base).toBe(v.signature_base);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(14);
  });

  it('reads the vector signatures as we write them: P-256 r||s and ML-DSA-44, both over the base', () => {
    for (const v of vectors.http_signatures) {
      if (v.signature_base === null || !v.expect.valid || v.expect.mldsa !== 'valid') continue;
      const pk = fromHex(v.trusted_keys[0]!);
      expect(verifyHalves(pk, v.signature_base, v.signature)).toEqual({ ecdsa: true, mldsa: true });
    }
  });

  it('derives the sig-b1 label from the public key as the vectors do', async () => {
    const b1 = vectors.labels.find((l) => l.suite === 'sig-b1')!;
    const { sha384 } = await import('@noble/hashes/sha2.js');
    const id = Buffer.from(sha384(fromHex(b1.public_key)).subarray(0, 8)).toString('hex');
    expect(`sig-b1.${id}`).toBe(b1.label);
  });

  it('computes Content-Digest as the vectors do', async () => {
    for (const r of vectors.rfp) {
      expect(await contentDigest(fromHex(r.body))).toBe(r.content_digest);
    }
  });
});

describe('RequestSigningKey', () => {
  it('signs a request that verifies on both halves, with a fresh nonce each time', async () => {
    const key = await generateRequestSigningKey();
    expect(key.publicKey().length).toBe(65 + 1312);
    expect(key.label()).toMatch(/^sig-b1\.[0-9a-f]{16}$/);
    const body = utf8('{"a":1}');
    const h1 = await key.signRequest({ method: 'POST', url: 'https://API.Autessa.com:8443/clients/aaf/inspect?x=1&y=2', body });
    const h2 = await key.signRequest({ method: 'POST', url: 'https://API.Autessa.com:8443/clients/aaf/inspect?x=1&y=2', body });
    expect(h1['Autessa-Session']).toBe('apikey');
    expect(h1['Content-Digest']).toBe(`sha-256=:${createHash('sha256').update(body).digest('base64')}:`);
    const inA = membersOf(h1['Signature-Input']!);
    expect(inA.b).toBe(inA.a);
    const params = paramsOf(inA.a);
    expect(params.keyid).toBe(key.label());
    expect(params.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(paramsOf(membersOf(h2['Signature-Input']!).a).nonce).not.toBe(params.nonce);
    const base = signatureBase(
      { method: 'POST', authority: 'api.autessa.com:8443', path: '/clients/aaf/inspect', query: 'x=1&y=2', contentDigest: h1['Content-Digest']!, session: 'apikey' },
      params,
    );
    expect(base.split('\n')[1]).toBe('"@authority": api.autessa.com:8443');
    expect(verifyHalves(key.publicKey(), base, h1['Signature']!)).toEqual({ ecdsa: true, mldsa: true });
    // A changed request does not verify.
    const changed = base.replace('/clients/aaf/inspect', '/clients/aaf/other');
    expect(verifyHalves(key.publicKey(), changed, h1['Signature']!)).toEqual({ ecdsa: false, mldsa: false });
  });

  it('signs "?" alone for a request without a query', async () => {
    const key = await generateRequestSigningKey();
    const h = await key.signRequest({ method: 'GET', url: 'https://api.autessa.com/x', body: new Uint8Array(0) });
    const params = paramsOf(membersOf(h['Signature-Input']!).a);
    const base = signatureBase(
      { method: 'GET', authority: 'api.autessa.com', path: '/x', query: '', contentDigest: h['Content-Digest']!, session: 'apikey' },
      params,
    );
    expect(base).toContain('\n"@query": ?\n');
    expect(h['Content-Digest']).toBe('sha-256=:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=:');
    expect(verifyHalves(key.publicKey(), base, h['Signature']!).ecdsa).toBe(true);
  });

  it('round-trips the key file (JSON text and a file path) to the same key', async () => {
    const key = await generateRequestSigningKey();
    const json = key.toJson();
    expect(JSON.parse(json)).toMatchObject({ suite: 'sig-b1' });
    const again = await RequestSigningKey.load(json);
    expect(again.publicKeyBase64()).toBe(key.publicKeyBase64());
    const dir = mkdtempSync(join(tmpdir(), 'autessa-sign-'));
    const file = join(dir, 'key.json');
    writeFileSync(file, json);
    expect((await RequestSigningKey.load(file)).label()).toBe(key.label());
  });

  it('derives the key from its seeds deterministically', async () => {
    const seed = new Uint8Array(32).fill(7);
    const scalar = new Uint8Array(32).fill(1);
    const a = await RequestSigningKey.fromSeeds(seed, scalar);
    const b = await RequestSigningKey.fromSeeds(seed, scalar);
    expect(a.publicKeyBase64()).toBe(b.publicKeyBase64());
    expect(Buffer.from(a.publicKey().subarray(0, 65)).toString('hex')).toBe(Buffer.from(p256.getPublicKey(scalar, false)).toString('hex'));
    expect(Buffer.from(a.publicKey().subarray(65)).toString('hex')).toBe(Buffer.from(ml_dsa44.keygen(seed).publicKey).toString('hex'));
  });

  it('refuses a malformed key file with a clear message', async () => {
    await expect(RequestSigningKey.load('{"suite":"sig-h1","mldsaSeed":"","ecdsaP256":""}')).rejects.toThrow(/suite/);
    await expect(RequestSigningKey.load('{"suite":"sig-b1","mldsaSeed":"AAAA","ecdsaP256":"AAAA"}')).rejects.toThrow(/32 bytes/);
    await expect(RequestSigningKey.load('{not json')).rejects.toThrow(/JSON/);
  });
});

describe('AutessaClient with a request signing key', () => {
  it('sends no new headers when no key is set (unchanged behaviour)', async () => {
    const mock = mockFetch([{ json: {} }]);
    await new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }).post('/clients/aaf/inspect', { a: 1 });
    const h = mock.calls[0]!.headers;
    for (const name of ['signature', 'signature-input', 'content-digest', 'autessa-session']) expect(h[name]).toBeUndefined();
    expect(typeof mock.calls[0]!.rawBody).toBe('string');
  });

  it('signs the exact bytes it sends, and signs every retry afresh', async () => {
    const key = await generateRequestSigningKey();
    const mock = mockFetch([{ status: 503, json: {} }, { json: { ok: true } }]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep, requestSigningKey: key });
    await c.post('/clients/aaf/inspect', { sessionId: 's1' }, { query: { q: 'a b' } });
    expect(mock.calls.length).toBe(2);
    const nonces = new Set<string>();
    for (const call of mock.calls) {
      const sent = call.rawBody as Uint8Array;
      expect(new TextDecoder().decode(sent)).toBe('{"sessionId":"s1"}');
      expect(call.headers['content-type']).toBe('application/json');
      expect(call.headers['authorization']).toBe(TEST_KEY);
      expect(call.headers['content-digest']).toBe(`sha-256=:${createHash('sha256').update(sent).digest('base64')}:`);
      const params = paramsOf(membersOf(call.headers['signature-input']!).a);
      nonces.add(params.nonce);
      const base = signatureBase(
        {
          method: 'POST',
          authority: call.url.host,
          path: call.url.pathname,
          query: call.url.search.slice(1),
          contentDigest: call.headers['content-digest']!,
          session: call.headers['autessa-session']!,
        },
        params,
      );
      expect(verifyHalves(key.publicKey(), base, call.headers['signature']!)).toEqual({ ecdsa: true, mldsa: true });
    }
    expect(nonces.size).toBe(2);
  });

  it('reads the key from AUTESSA_REQUEST_SIGNING_KEY', async () => {
    const key = await generateRequestSigningKey();
    process.env[REQUEST_SIGNING_KEY_ENV] = key.toJson();
    try {
      const mock = mockFetch([{ json: {} }]);
      await new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch }).get('/clients/aaf/events');
      expect(paramsOf(mock.calls[0]!.headers['signature-input']!).keyid).toBe(key.label());
    } finally {
      delete process.env[REQUEST_SIGNING_KEY_ENV];
    }
  });

  it('reports a bad key on the first request, before anything is sent', async () => {
    const mock = mockFetch([]);
    const c = new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, requestSigningKey: '{"suite":"sig-b1"}' });
    await expect(c.get('/x')).rejects.toMatchObject({ code: 'invalid_signing_key' });
    expect(mock.calls.length).toBe(0);
  });

  it('signs a FormData body as the bytes it sends, with their multipart type', async () => {
    const key = await generateRequestSigningKey();
    const mock = mockFetch([{ json: {} }]);
    const form = new FormData();
    form.set('file', new Blob(['hello']), 'a.txt');
    await new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, requestSigningKey: key }).request({
      method: 'POST',
      path: '/clients/upload',
      rawBody: form,
      idempotencyKey: false,
    });
    const call = mock.calls[0]!;
    expect(call.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
    const sent = call.rawBody as Uint8Array;
    expect(new TextDecoder().decode(sent)).toContain('hello');
    expect(call.headers['content-digest']).toBe(`sha-256=:${createHash('sha256').update(sent).digest('base64')}:`);
  });
});
