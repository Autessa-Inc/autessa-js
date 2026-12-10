// The local runner's cryptoUtils: secure randomness (randomToken, randomBytes, randomUUID) with the platform's
// signatures and input checks, and a constant-time timingSafeEqual.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Project, Tool, projectToManifest } from '../src/internal';
import { Backend, BASE62, randomBytesArgs, randomTokenArgs, type HostApi } from '../src/harness/core';
import { nodeHost } from '../src/harness/node';

// One tool that runs whatever expression it is given and answers its JSON.
const EVAL = `var out;
try { out = { ok: true, value: (0, eval)(variables.get('expr')) }; } catch (e) { out = { ok: false, message: String(e && e.message ? e.message : e) }; }
response.setResponse(JSON.stringify(out));
`;

function backend(dir: string, host: HostApi = nodeHost): Backend {
  mkdirSync(join(dir, 'tools'), { recursive: true });
  writeFileSync(join(dir, 'tools', 'eval.as'), EVAL);
  const p = new Project({ name: 'crypto' });
  new Tool(p, 'Eval', { source: 'tools/eval.as', description: 'Evaluates one expression.', inputSchema: { type: 'object', properties: { expr: { type: 'string' } } } });
  const m = projectToManifest(p, dir);
  const sources: Record<string, string> = {};
  for (const f of m.files) sources[f.hash] = readFileSync(f.absPath, 'utf8');
  return new Backend({ manifest: m.manifest, sources }, host);
}

describe('cryptoUtils in the local runner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autessa-crypto-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const b = backend(dir);
  const run = (expr: string): { ok: boolean; value?: any; message?: string } => JSON.parse(b.run('Eval', { expr }).response ?? 'null');

  it('randomToken: base62 by default, the length asked for, never repeating', () => {
    const r = run('[cryptoUtils.randomToken(32), cryptoUtils.randomToken(32), cryptoUtils.randomToken(1), cryptoUtils.randomToken(1024).length]');
    expect(r.ok).toBe(true);
    const [a, c, one, long] = r.value;
    expect(a).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(c).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(a).not.toBe(c);
    expect(one).toMatch(/^[A-Za-z0-9]$/);
    expect(long).toBe(1024);
  });

  it('randomToken: a custom alphabet, every character drawn from it', () => {
    const r = run("cryptoUtils.randomToken(200, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789')");
    expect(r.ok).toBe(true);
    expect(r.value).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{200}$/);
    expect(run("cryptoUtils.randomToken(64, '01')").value).toMatch(/^[01]{64}$/);
  });

  it('randomToken: refuses lengths and alphabets the platform refuses', () => {
    for (const expr of ['cryptoUtils.randomToken(0)', 'cryptoUtils.randomToken(1025)', 'cryptoUtils.randomToken(2.5)', "cryptoUtils.randomToken('8')", 'cryptoUtils.randomToken()']) {
      const r = run(expr);
      expect(r.ok, expr).toBe(false);
      expect(r.message).toMatch(/length must be a whole number from 1 to 1024/);
    }
    for (const expr of ["cryptoUtils.randomToken(8, 'a')", "cryptoUtils.randomToken(8, 'aab')", "cryptoUtils.randomToken(8, '')", 'cryptoUtils.randomToken(8, 7)', `cryptoUtils.randomToken(8, ${JSON.stringify(Array.from({ length: 257 }, (_, i) => String.fromCodePoint(0x100 + i)).join(''))})`]) {
      const r = run(expr);
      expect(r.ok, expr).toBe(false);
      expect(r.message).toMatch(/alphabet must be a string of 2 to 256 unique characters/);
    }
  });

  it('randomToken is unbiased: every character of a 62-letter alphabet turns up about equally often', () => {
    const text: string = run('cryptoUtils.randomToken(1024) + cryptoUtils.randomToken(1024) + cryptoUtils.randomToken(1024) + cryptoUtils.randomToken(1024)').value;
    const counts = new Map<string, number>();
    for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    expect(counts.size).toBeGreaterThan(55);
    // 4096 draws over 62 letters: about 66 each; a biased modulo source would skew far past these bounds.
    for (const n of counts.values()) expect(n).toBeLessThan(140);
  });

  it('randomBytes: hex, padded base64 and unpadded base64url of n bytes', () => {
    const r = run("[cryptoUtils.randomBytes(16, 'hex'), cryptoUtils.randomBytes(16, 'base64'), cryptoUtils.randomBytes(16, 'base64url'), cryptoUtils.randomBytes(32, 'HEX'), cryptoUtils.randomBytes(4096, 'hex').length]");
    expect(r.ok).toBe(true);
    const [hex, b64, b64url, upper, big] = r.value;
    expect(hex).toMatch(/^[0-9a-f]{32}$/);
    expect(b64).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(b64url).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(upper).toMatch(/^[0-9a-f]{64}$/);
    expect(big).toBe(8192);
  });

  it('randomBytes: refuses sizes and encodings the platform refuses', () => {
    for (const expr of ["cryptoUtils.randomBytes(0, 'hex')", "cryptoUtils.randomBytes(4097, 'hex')", "cryptoUtils.randomBytes(1.5, 'hex')"]) {
      expect(run(expr).message, expr).toMatch(/n must be a whole number from 1 to 4096/);
    }
    for (const expr of ["cryptoUtils.randomBytes(8, 'base32')", 'cryptoUtils.randomBytes(8)']) {
      expect(run(expr).message, expr).toMatch(/encoding must be hex, base64 or base64url/);
    }
  });

  it('randomUUID: RFC 4122 version 4, lowercase, different every time', () => {
    const r = run('[cryptoUtils.randomUUID(), cryptoUtils.randomUUID()]');
    expect(r.ok).toBe(true);
    for (const u of r.value) expect(u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(r.value[0]).not.toBe(r.value[1]);
  });

  it('randomness is not the seeded Math.random: two fresh runners give different tokens', () => {
    const again = backend(mkdtempSync(join(tmpdir(), 'autessa-crypto-2-')));
    const x = JSON.parse(again.run('Eval', { expr: '[Math.random(), cryptoUtils.randomToken(16)]' }).response!).value;
    const y = JSON.parse(backend(mkdtempSync(join(tmpdir(), 'autessa-crypto-3-'))).run('Eval', { expr: '[Math.random(), cryptoUtils.randomToken(16)]' }).response!).value;
    expect(x[1]).not.toBe(y[1]);
  });

  it('timingSafeEqual: equal strings only; null, undefined, other lengths and other content are false', () => {
    const r = run("[cryptoUtils.timingSafeEqual('abc', 'abc'), cryptoUtils.timingSafeEqual('abc', 'abd'), cryptoUtils.timingSafeEqual('abc', 'abcd'), cryptoUtils.timingSafeEqual('', ''), cryptoUtils.timingSafeEqual(null, null), cryptoUtils.timingSafeEqual(undefined, 'a'), cryptoUtils.timingSafeEqual('a', null), cryptoUtils.timingSafeEqual('é', 'é')]");
    expect(r.value).toEqual([true, false, false, true, false, false, false, true]);
  });

  it('timingSafeEqual goes to the host (constant time there), not a JS ===', () => {
    const seen: Array<[string, string]> = [];
    const spy: HostApi = { ...nodeHost, timingSafeEqual: (a, c) => (seen.push([a, c]), nodeHost.timingSafeEqual(a, c)) };
    const s = backend(mkdtempSync(join(tmpdir(), 'autessa-crypto-4-')), spy);
    expect(JSON.parse(s.run('Eval', { expr: "cryptoUtils.timingSafeEqual('k1', 'k1')" }).response!).value).toBe(true);
    expect(seen).toEqual([['k1', 'k1']]);
  });
});

describe('the node host', () => {
  it('timingSafeEqual compares content and length', () => {
    expect(nodeHost.timingSafeEqual('secret', 'secret')).toBe(true);
    expect(nodeHost.timingSafeEqual('secret', 'secreT')).toBe(false);
    expect(nodeHost.timingSafeEqual('secret', 'secret ')).toBe(false);
    expect(nodeHost.timingSafeEqual('', 'x')).toBe(false);
  });

  it('randomToken draws only from the alphabet, code points included', () => {
    expect(nodeHost.randomToken(50, '🙂x')).toMatch(/^(?:🙂|x){50}$/u);
  });
});

describe('argument checks', () => {
  it('randomToken defaults to base62', () => {
    expect(randomTokenArgs(8, null)).toEqual({ length: 8, alphabet: BASE62 });
    expect(BASE62).toHaveLength(62);
  });
  it('randomBytes lowercases the encoding', () => {
    expect(randomBytesArgs(8, 'Base64URL')).toEqual({ n: 8, encoding: 'base64url' });
  });
});
