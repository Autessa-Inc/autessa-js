import { toHex, webCrypto } from './runtime';

export interface VerifyWebhookOptions {
  /** Maximum age of the timestamp, in seconds. Default 300. */
  toleranceSec?: number;
  /** Clock for tests, in milliseconds since the epoch. */
  now?: number;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Computes the signature header value Autessa sends: `sha256=<hex>`. */
export async function signWebhook(rawBody: string | Uint8Array, timestamp: string, secret: string): Promise<string> {
  const c = await webCrypto();
  const enc = new TextEncoder();
  const key = await c.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bodyBytes = typeof rawBody === 'string' ? enc.encode(rawBody) : rawBody;
  const prefix = enc.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + bodyBytes.length);
  message.set(prefix, 0);
  message.set(bodyBytes, prefix.length);
  const sig = await c.subtle.sign('HMAC', key, message);
  return `sha256=${toHex(sig)}`;
}

/**
 * Checks an Autessa webhook. Pass the raw request body exactly as received (before JSON parsing),
 * the `X-Autessa-Signature` and `X-Autessa-Timestamp` headers, and your webhook secret.
 * Returns true only when the signature matches and the timestamp is within the tolerance.
 *
 *   const ok = await verifyWebhook(rawBody, req.headers['x-autessa-signature'], req.headers['x-autessa-timestamp'], secret);
 */
export async function verifyWebhook(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  timestampHeader: string | null | undefined,
  secret: string,
  toleranceSec: number | VerifyWebhookOptions = 300,
): Promise<boolean> {
  const opts: VerifyWebhookOptions = typeof toleranceSec === 'number' ? { toleranceSec } : toleranceSec;
  const tolerance = opts.toleranceSec ?? 300;
  if (!signatureHeader || !timestampHeader || !secret) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts)) return false;
  // Accept seconds or milliseconds.
  const tsMs = ts > 1e12 ? ts : ts * 1000;
  const now = opts.now ?? Date.now();
  if (Math.abs(now - tsMs) > tolerance * 1000) return false;

  const expected = await signWebhook(rawBody, timestampHeader, secret);
  // The header may carry several comma-separated signatures (for secret rotation).
  return signatureHeader
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .some((candidate) => timingSafeEqual(candidate, expected));
}
