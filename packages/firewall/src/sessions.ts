import { type AutessaClient, AutessaError, PermissionError, RateLimitError, env, type SessionStartResponse } from '@autessa/core';
import { checkConversationId } from './conversation';
import { failModeApplies } from './decision';

export interface FirewallSessionOptions {
  /**
   * Your session signing secret, from AI Firewall > Session signing. With it, ids are signed here and
   * `session/start` is never called. Server only. Default: env `AUTESSA_SESSION_SECRET`.
   */
  secret?: string;
  /** Default `PRODUCTION`. The same conversation id gives a different session in each. */
  environment?: 'PRODUCTION' | 'SANDBOX';
}

const SIGNED = /^aafs1\./;
const MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000;
/** A new id is fetched this long before the old one ends. */
const RENEW_BEFORE_MS = 60 * 60 * 1000;
/** Ids kept in memory; the least recently used goes first. A dropped one is started again when needed. */
const MAX_KEPT = 10_000;

interface Kept {
  id: Promise<string>;
  expiresAt: number;
}

/** True for an id made by `session/start` or signed by your server, rather than your own conversation id. */
export function isSignedSessionId(id: unknown): id is string {
  return typeof id === 'string' && SIGNED.test(id);
}

/**
 * Turns your conversation ids into signed firewall session ids, and keeps them in memory until shortly before they
 * end. `Firewall` uses it on every check, so you only need it to hand a browser the signed id.
 */
export class FirewallSessions {
  private readonly kept = new Map<string, Kept>();

  constructor(
    private readonly client: AutessaClient,
    private readonly options: FirewallSessionOptions = {},
    /** The longest to wait for a new id, retries included. */
    private readonly timeoutMs: number = client.timeoutMs,
  ) {}

  /**
   * The signed id for a conversation and the person in it. Send the same `subjectId` with every check of the
   * conversation. An id that is already signed is returned as it is.
   */
  async get(conversationId: string, subjectId?: string | null): Promise<string> {
    if (isSignedSessionId(conversationId)) return conversationId;
    checkConversationId(conversationId);
    const key = this.key(conversationId, subjectId);
    const kept = this.kept.get(key);
    if (kept) {
      this.kept.delete(key); // re-inserted below, so the least recently used is first
      this.kept.set(key, kept);
      const now = Date.now();
      if (now < kept.expiresAt - RENEW_BEFORE_MS) return kept.id;
      try {
        return await this.start(key, conversationId, subjectId);
      } catch (err) {
        const later = failModeApplies(err) || err instanceof RateLimitError;
        if (!later || now >= kept.expiresAt) throw err;
        this.kept.set(key, kept); // no new one right now, and the old id still works
        return kept.id;
      }
    }
    return this.start(key, conversationId, subjectId);
  }

  /** Gets a new id for the conversation after `SESSION_EXPIRED`. `used` is the id that was refused. */
  async renew(conversationId: string, subjectId: string | null | undefined, used: string): Promise<string> {
    const key = this.key(conversationId, subjectId);
    const kept = this.kept.get(key);
    // Another check may have renewed it already.
    if (kept && (await kept.id.catch(() => used)) !== used) return kept.id;
    return this.start(key, conversationId, subjectId);
  }

  private key(conversationId: string, subjectId: string | null | undefined): string {
    return JSON.stringify([conversationId, subjectId || '']);
  }

  private start(key: string, conversationId: string, subjectId: string | null | undefined): Promise<string> {
    const entry: Kept = { id: Promise.resolve(''), expiresAt: Date.now() + MAX_AGE_MS };
    entry.id = this.create(conversationId, subjectId || undefined).then(
      ({ id, expiresAt }) => {
        entry.expiresAt = expiresAt;
        return id;
      },
      (err: unknown) => {
        if (this.kept.get(key) === entry) this.kept.delete(key); // a failed start is not remembered
        throw err;
      },
    );
    this.kept.delete(key);
    this.kept.set(key, entry);
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return entry.id;
  }

  private async create(conversationId: string, subjectId: string | undefined): Promise<{ id: string; expiresAt: number }> {
    const secret = this.options.secret ?? env('AUTESSA_SESSION_SECRET');
    if (secret !== undefined) {
      // Loaded only here, through the package's own entry point, so a browser build gets the version without
      // signing code.
      const signing = (await import('@autessa/firewall/signing' as string)) as typeof import('./signing');
      return { id: await signing.signConversation(secret, conversationId, subjectId), expiresAt: Date.now() + MAX_AGE_MS };
    }
    let res: SessionStartResponse;
    try {
      res = await this.client.post<SessionStartResponse>('/clients/aaf/session/start', {
        conversationId,
        ...(subjectId ? { subjectId } : {}),
        ...(this.options.environment ? { environment: this.options.environment } : {}),
      }, { timeoutMs: this.timeoutMs, totalTimeoutMs: this.timeoutMs });
    } catch (err) {
      if (err instanceof PermissionError && !err.code.startsWith('SESSION_')) {
        throw new PermissionError({
          ...err.toJSON(),
          code: 'SESSION_START_NOT_ALLOWED',
          message: `This API key can't start firewall sessions: it needs the AAF_SESSION_START permission. (${err.message})`,
          hint: 'Add AAF_SESSION_START to the key in Autessa, or set AUTESSA_SESSION_SECRET to sign session ids on your own server.',
        });
      }
      throw err;
    }
    if (!isSignedSessionId(res?.sessionId)) {
      throw new AutessaError({
        status: 200,
        code: 'BAD_RESPONSE',
        message: 'session/start returned no session id. Check AUTESSA_BASE_URL and any proxy in between.',
      });
    }
    const expiresAt = Date.parse(res.expiresAt ?? '');
    return { id: res.sessionId, expiresAt: Number.isNaN(expiresAt) ? Date.now() + MAX_AGE_MS : expiresAt };
  }
}
