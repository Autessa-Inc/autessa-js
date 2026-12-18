/**
 * Signing firewall session ids on your own server: `@autessa/firewall/signing`. Server only. A browser build gets a
 * version of this module that has no signing code and throws.
 *
 * You rarely need it directly: with `AUTESSA_SESSION_SECRET` set, `Firewall` signs for you.
 */
import { AutessaError, webCrypto } from '@autessa/core';
import { checkConversationId } from './conversation';

export { checkConversationId } from './conversation';

const SECRET = /^aafsk1\.([A-Za-z0-9]{1,32})\.([A-Za-z0-9]{12})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const encoder = new TextEncoder();

/** The parts of a session signing secret. */
export interface SessionSecret {
  company: string;
  kid: string;
  signingKey: Uint8Array;
  conversationKey: Uint8Array;
}

function serverOnly(): void {
  const g = globalThis as { window?: unknown; document?: unknown };
  if (g.window !== undefined && g.document !== undefined) {
    throw new AutessaError({
      status: 0,
      code: 'SESSION_SIGNING_IN_BROWSER',
      message: 'Session ids are signed on your server, never in a browser. Send the browser the signed id instead.',
    });
  }
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | undefined {
  const raw = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  return toBase64Url(bytes) === text ? bytes : undefined; // one spelling per key: stray trailing bits are refused
}

/** Each value as UTF-8 with its byte length in front (4 bytes, big-endian). */
function fields(...values: string[]): Uint8Array {
  const parts = values.map((v) => encoder.encode(v));
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const p of parts) {
    view.setUint32(at, p.length);
    out.set(p, at + 4);
    at += 4 + p.length;
  }
  return out;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const { subtle } = await webCrypto();
  const k = await subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await subtle.sign('HMAC', k, data as BufferSource));
}

/** Reads a signing secret. Throws when it isn't one; the error never contains the secret. */
export function parseSessionSecret(secret: string): SessionSecret {
  serverOnly();
  const m = SECRET.exec(secret);
  const signingKey = m && fromBase64Url(m[3]!);
  const conversationKey = m && fromBase64Url(m[4]!);
  if (!m || !signingKey || !conversationKey) {
    throw new AutessaError({
      status: 0,
      code: 'SESSION_SECRET_INVALID',
      message:
        'The session signing secret is not valid. Copy it again from AI Firewall > Session signing: it starts with "aafsk1." and has no spaces around it.',
    });
  }
  return { company: m[1]!, kid: m[2]!, signingKey, conversationKey };
}

/** The bytes a session id's signature covers. */
export function sessionSignedInput(secret: SessionSecret, rid: string, issuedAt: number, subjectId?: string | null): Uint8Array {
  return fields('aafs1', secret.company, secret.kid, rid, String(issuedAt), subjectId ? 'subject' : 'anon', subjectId || '');
}

/** The session a conversation id stands for: the same one after a restart, on another server or after a rotation. */
export async function deriveSession(secret: SessionSecret, conversationId: string): Promise<string> {
  checkConversationId(conversationId);
  return toBase64Url((await hmac(secret.conversationKey, fields('aafs1-rid', conversationId))).subarray(0, 16));
}

/** Signs a session (`rid`) for one person, at `issuedAt` (seconds since 1970). */
export async function signSession(secret: SessionSecret, rid: string, issuedAt: number, subjectId?: string | null): Promise<string> {
  serverOnly();
  const sig = await hmac(secret.signingKey, sessionSignedInput(secret, rid, issuedAt, subjectId));
  return `aafs1.${secret.kid}.${rid}.${issuedAt}.${toBase64Url(sig)}`;
}

/** The signed session id for a conversation and the person in it. */
export async function signConversation(secret: string, conversationId: string, subjectId?: string | null): Promise<string> {
  const parsed = parseSessionSecret(secret);
  return signSession(parsed, await deriveSession(parsed, conversationId), Math.floor(Date.now() / 1000), subjectId);
}
