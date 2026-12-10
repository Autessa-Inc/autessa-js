/** Small helpers that work in Node 18+, browsers, Deno, Bun and edge runtimes. */

/** Reads an environment variable without assuming `process` exists. */
export function env(name: string): string | undefined {
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const value = proc?.env?.[name];
  return value === undefined || value === '' ? undefined : value;
}

type WebCrypto = {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
  randomUUID?: () => string;
  subtle: SubtleCrypto;
};

let cachedCrypto: WebCrypto | undefined;

/** Web Crypto, falling back to `node:crypto` on Node 18 where it is not global. */
export async function webCrypto(): Promise<WebCrypto> {
  if (cachedCrypto) return cachedCrypto;
  const g = (globalThis as { crypto?: WebCrypto }).crypto;
  if (g?.subtle) {
    cachedCrypto = g;
    return g;
  }
  const mod = (await import(/* webpackIgnore: true */ 'node:crypto')) as unknown as { webcrypto: WebCrypto };
  cachedCrypto = mod.webcrypto;
  return cachedCrypto;
}

/** A random UUIDv4. */
export async function randomUUID(): Promise<string> {
  const c = await webCrypto();
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const b = c.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
}

/** SHA-256 of bytes or text, as lowercase hex. */
export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const c = await webCrypto();
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return toHex(await c.subtle.digest('SHA-256', bytes as BufferSource));
}

/** Base64 for bytes, without depending on Buffer. */
export function bytesToBase64(bytes: Uint8Array): string {
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) return B.from(bytes).toString('base64');
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
