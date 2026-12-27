/**
 * Signed API requests (opt-in): Autessa Identity wire spec v1, "Request signatures". RFC 9421 HTTP Message
 * Signatures with the `sig-b1` suite: ECDSA P-256/SHA-256 and ML-DSA-44 (FIPS 204, pure, empty context) over the same
 * signature base.
 *
 *   Signature-Input: a=<params>, b=<params>
 *   Signature: a=:<P-256 r||s, base64>:, b=:<ML-DSA-44, base64>:
 *   <params> = ("@method" "@authority" "@path" "@query" "content-digest" "autessa-session");created=<s>;nonce="<b64url 16 bytes>";keyid="<label>";tag="autessa-v1"
 *
 * The signing side of Autessa's internal `@autessa/crypto` (AutessaBrainNode packages/crypto/src/httpsig.ts and
 * signer.ts), kept byte for byte the same and checked against the same cross-language vectors
 * (autessa-identity vectors/v1.json). Keep the three libraries (JS, Python, Java) in step.
 *
 * The crypto packages are loaded only when a signing key is used, so a client without one loads nothing new.
 */
import { bytesToBase64, env } from './runtime';

/** Env variable read when no `requestSigningKey` option is given. */
export const REQUEST_SIGNING_KEY_ENV = 'AUTESSA_REQUEST_SIGNING_KEY';
export const SIGNATURE_COMPONENTS = '("@method" "@authority" "@path" "@query" "content-digest" "autessa-session")';
export const SIGNATURE_TAG = 'autessa-v1';
/** The `Autessa-Session` value an API-key client signs. */
export const API_KEY_SESSION = 'apikey';
export const SIG_B1 = 'sig-b1';

export interface SignatureParams {
  created: number;
  /** base64url without padding of 16 random bytes (22 characters). */
  nonce: string;
  keyid: string;
}

/** The parts of a request the signature covers. `query` has no leading `?` and is empty when there is none. */
export interface SignedRequestParts {
  method: string;
  authority: string;
  path: string;
  query: string;
  contentDigest: string;
  session: string;
}

export function serializeSignatureParams(p: SignatureParams): string {
  return `${SIGNATURE_COMPONENTS};created=${p.created};nonce="${p.nonce}";keyid="${p.keyid}";tag="${SIGNATURE_TAG}"`;
}

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
const trimSpTab = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, '');

/**
 * The RFC 9421 signature base: one line per component, `@signature-params` last, joined by LF, no trailing LF.
 * `@authority` is lowercased, `@query` is `?` plus the query (`?` alone when there is none), field values are
 * trimmed of surrounding spaces and tabs.
 */
export function signatureBase(req: SignedRequestParts, params: SignatureParams): string {
  const fields = [req.method, req.authority, req.path, req.query, req.contentDigest, req.session];
  if (fields.some((f) => /[\n\r\0]/.test(f))) throw new Error('A signed request part contains a line break or NUL.');
  return [
    `"@method": ${req.method}`,
    `"@authority": ${asciiLower(req.authority)}`,
    `"@path": ${req.path}`,
    `"@query": ?${req.query}`,
    `"content-digest": ${trimSpTab(req.contentDigest)}`,
    `"autessa-session": ${trimSpTab(req.session)}`,
    `"@signature-params": ${serializeSignatureParams(params)}`,
  ].join('\n');
}

type Noble = {
  p256: typeof import('@noble/curves/nist.js').p256;
  ml_dsa44: typeof import('@noble/post-quantum/ml-dsa.js').ml_dsa44;
  sha256: typeof import('@noble/hashes/sha2.js').sha256;
  sha384: typeof import('@noble/hashes/sha2.js').sha384;
  randomBytes: typeof import('@noble/hashes/utils.js').randomBytes;
};

let noble: Promise<Noble> | undefined;

async function loadNoble(): Promise<Noble> {
  noble ??= (async () => {
    try {
      const [curves, pq, sha2, utils] = await Promise.all([
        import('@noble/curves/nist.js'),
        import('@noble/post-quantum/ml-dsa.js'),
        import('@noble/hashes/sha2.js'),
        import('@noble/hashes/utils.js'),
      ]);
      return { p256: curves.p256, ml_dsa44: pq.ml_dsa44, sha256: sha2.sha256, sha384: sha2.sha384, randomBytes: utils.randomBytes };
    } catch (err) {
      noble = undefined;
      throw new Error(
        `Signed requests need @noble/curves, @noble/hashes and @noble/post-quantum (installed with @autessa/core; Node 20.19+): ${(err as Error)?.message ?? String(err)}`,
      );
    }
  })();
  return noble;
}

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function base64ToBytes(s: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) throw new Error('Not standard base64.');
  const B = (globalThis as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (B) return new Uint8Array(B.from(s, 'base64'));
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

function base64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** `sha-256=:<base64 of SHA-256(body)>:` (RFC 9530; an empty body is the digest of zero bytes). */
export async function contentDigest(body: Uint8Array): Promise<string> {
  const { sha256 } = await loadNoble();
  return `sha-256=:${bytesToBase64(sha256(body))}:`;
}

/**
 * A client's `sig-b1` request-signing key: the 32-byte ML-DSA-44 seed and the 32-byte P-256 private scalar. Its
 * public key (P-256 SEC1 uncompressed, then ML-DSA-44) is what the key's owner registers for the API key.
 */
export class RequestSigningKey {
  readonly #mldsaSeed: Uint8Array;
  readonly #ecScalar: Uint8Array;
  readonly #publicKey: Uint8Array;
  readonly #mldsaSecret: Uint8Array;
  readonly #label: string;

  private constructor(mldsaSeed: Uint8Array, ecScalar: Uint8Array, n: Noble) {
    if (mldsaSeed.length !== 32) throw new Error('mldsaSeed must be 32 bytes.');
    if (ecScalar.length !== 32) throw new Error('ecdsaP256 must be a 32-byte private scalar.');
    this.#mldsaSeed = Uint8Array.from(mldsaSeed);
    this.#ecScalar = Uint8Array.from(ecScalar);
    const { secretKey, publicKey: pq } = n.ml_dsa44.keygen(this.#mldsaSeed);
    let ec: Uint8Array;
    try {
      ec = n.p256.getPublicKey(this.#ecScalar, false);
    } catch {
      throw new Error('ecdsaP256 is not a valid P-256 private scalar.');
    }
    this.#mldsaSecret = secretKey;
    this.#publicKey = new Uint8Array(ec.length + pq.length);
    this.#publicKey.set(ec, 0);
    this.#publicKey.set(pq, ec.length);
    this.#label = `${SIG_B1}.${hex(n.sha384(this.#publicKey).subarray(0, 8))}`;
  }

  /** A new random key. */
  static async generate(): Promise<RequestSigningKey> {
    const n = await loadNoble();
    return new RequestSigningKey(n.randomBytes(32), n.p256.utils.randomSecretKey(), n);
  }

  /** From the key's parts (tests, or keys kept elsewhere). */
  static async fromSeeds(mldsaSeed: Uint8Array, ecdsaP256: Uint8Array): Promise<RequestSigningKey> {
    return new RequestSigningKey(mldsaSeed, ecdsaP256, await loadNoble());
  }

  /** From the key file's JSON: `{"suite":"sig-b1","mldsaSeed":"<base64>","ecdsaP256":"<base64>"}`. */
  static async fromJson(text: string): Promise<RequestSigningKey> {
    let o: { suite?: unknown; mldsaSeed?: unknown; ecdsaP256?: unknown };
    try {
      o = JSON.parse(text) as typeof o;
    } catch {
      throw new Error('The request signing key is not valid JSON.');
    }
    if (o === null || typeof o !== 'object') throw new Error('The request signing key must be a JSON object.');
    if (o.suite !== SIG_B1) throw new Error(`The request signing key's suite must be "${SIG_B1}".`);
    if (typeof o.mldsaSeed !== 'string' || typeof o.ecdsaP256 !== 'string') {
      throw new Error('The request signing key needs "mldsaSeed" and "ecdsaP256" (standard base64).');
    }
    return RequestSigningKey.fromSeeds(base64ToBytes(o.mldsaSeed), base64ToBytes(o.ecdsaP256));
  }

  /** The key's JSON text, or (Node, Deno, Bun) the path of a file holding it. */
  static async load(valueOrPath: string): Promise<RequestSigningKey> {
    const v = valueOrPath.trim();
    if (v.startsWith('{')) return RequestSigningKey.fromJson(v);
    let text: string;
    try {
      const fs = (await import(/* webpackIgnore: true */ 'node:fs/promises')) as unknown as {
        readFile(p: string, enc: string): Promise<string>;
      };
      text = await fs.readFile(v, 'utf8');
    } catch (err) {
      throw new Error(`Could not read the request signing key file: ${(err as Error)?.message ?? String(err)}`);
    }
    return RequestSigningKey.fromJson(text);
  }

  /** The two-part public key: P-256 SEC1 uncompressed (65 bytes), then ML-DSA-44 (1312 bytes). */
  publicKey(): Uint8Array {
    return Uint8Array.from(this.#publicKey);
  }

  /** The public key in standard base64: what you register for the API key. */
  publicKeyBase64(): string {
    return bytesToBase64(this.#publicKey);
  }

  /** `sig-b1.<first 8 bytes of SHA-384 over the public key, hex>`: the `keyid` every signature names. */
  label(): string {
    return this.#label;
  }

  /** The key file's JSON. It holds the private key: keep it like a password. */
  toJson(): string {
    return JSON.stringify({ suite: SIG_B1, mldsaSeed: bytesToBase64(this.#mldsaSeed), ecdsaP256: bytesToBase64(this.#ecScalar) });
  }

  /** Both halves over `msg`: P-256 `r || s` (64 bytes, never DER) and ML-DSA-44 (hedged). */
  async signHalves(msg: Uint8Array): Promise<{ ecdsa: Uint8Array; mldsa: Uint8Array }> {
    const n = await loadNoble();
    const ecdsa = n.p256.sign(msg, this.#ecScalar, { prehash: true, lowS: false, format: 'compact', extraEntropy: true });
    const mldsa = n.ml_dsa44.sign(msg, this.#mldsaSecret, { extraEntropy: n.randomBytes(32) });
    return { ecdsa, mldsa };
  }

  /**
   * The headers for one request: `Content-Digest`, `Autessa-Session`, `Signature-Input` and `Signature`. `body` is
   * the exact bytes sent. Each call uses a fresh nonce and `created`, so sign every attempt.
   */
  async signRequest(
    req: { method: string; url: string; body: Uint8Array; session?: string },
    opts: { created?: number; nonce?: Uint8Array } = {},
  ): Promise<Record<string, string>> {
    const n = await loadNoble();
    const u = new URL(req.url);
    const nonce = opts.nonce ?? n.randomBytes(16);
    if (nonce.length !== 16) throw new Error('nonce must be 16 bytes.');
    const params: SignatureParams = {
      created: opts.created ?? Math.floor(Date.now() / 1000),
      nonce: base64url(nonce),
      keyid: this.#label,
    };
    const digest = `sha-256=:${bytesToBase64(n.sha256(req.body))}:`;
    const session = req.session ?? API_KEY_SESSION;
    const base = signatureBase(
      { method: req.method, authority: u.host, path: u.pathname, query: u.search.replace(/^\?/, ''), contentDigest: digest, session },
      params,
    );
    const { ecdsa, mldsa } = await this.signHalves(utf8(base));
    const p = serializeSignatureParams(params);
    return {
      'Content-Digest': digest,
      'Autessa-Session': session,
      'Signature-Input': `a=${p}, b=${p}`,
      Signature: `a=:${bytesToBase64(ecdsa)}:, b=:${bytesToBase64(mldsa)}:`,
    };
  }
}

/** A new random request-signing key. Save `toJson()` somewhere safe and register `publicKeyBase64()`. */
export function generateRequestSigningKey(): Promise<RequestSigningKey> {
  return RequestSigningKey.generate();
}

/** The option's key, else env `AUTESSA_REQUEST_SIGNING_KEY`; undefined when neither is set. */
export function resolveRequestSigningKey(
  option: RequestSigningKey | string | undefined,
): Promise<RequestSigningKey> | undefined {
  if (option instanceof RequestSigningKey) return Promise.resolve(option);
  const v = option ?? env(REQUEST_SIGNING_KEY_ENV);
  if (v === undefined || v.trim() === '') return undefined;
  return RequestSigningKey.load(v);
}

/**
 * The exact bytes a body sends, and the content type fetch would give it (for FormData, URLSearchParams and Blob
 * bodies). Signing needs the bytes, so a signed request sends these bytes instead of the original body.
 */
export async function bodyBytes(body: BodyInit | undefined): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  if (body === undefined || body === null) return { bytes: new Uint8Array(0), contentType: null };
  if (typeof body === 'string') return { bytes: utf8(body), contentType: null };
  if (body instanceof Uint8Array) return { bytes: body, contentType: null };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body), contentType: null };
  if (ArrayBuffer.isView(body)) return { bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength), contentType: null };
  const r = new Response(body);
  return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: r.headers.get('content-type') };
}
