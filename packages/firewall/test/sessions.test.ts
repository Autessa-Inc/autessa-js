import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutessaClient, AutessaError, ConnectionError, PermissionError, ValidationError } from '@autessa/core';
import { CONVERSATION_ID_PLACEHOLDERS } from '../src/conversation';
import { Firewall, failModeApplies } from '../src/index';
import * as browser from '../src/signing.browser';
import { deriveSession, parseSessionSecret, sessionSignedInput, signSession } from '../src/signing';
import { mockFetch, noSleep, TEST_KEY, type MockResponse, type RecordedCall } from '../../core/test/mockFetch';
import vectors from './fixtures/session-tokens.json';

const DAY = 24 * 60 * 60 * 1000;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('signing: the shared test vectors', () => {
  it.each(vectors.parseSecret)('parse: $name', (v) => {
    const s = parseSessionSecret(v.secret);
    expect([s.company, s.kid, hex(s.signingKey), hex(s.conversationKey)]).toEqual([v.company, v.kid, v.signingKeyHex, v.conversationKeyHex]);
  });
  it.each(vectors.parseSecretRefused)('not a secret: $name', (v) => {
    const err = (() => { try { parseSessionSecret(v.secret); } catch (e) { return e as AutessaError; } return undefined; })();
    expect(err?.code).toBe('SESSION_SECRET_INVALID');
    if (v.secret.trim()) expect(JSON.stringify(err)).not.toContain(v.secret.trim());
  });
  it.each(vectors.sign)('sign: $name', async (v) => {
    const s = parseSessionSecret(v.secret);
    expect(hex(sessionSignedInput(s, v.rid, v.iat, v.subjectId))).toBe(v.signedInputHex);
    expect(await signSession(s, v.rid, v.iat, v.subjectId)).toBe(v.token);
  });
  it.each(vectors.derive)('derive: $name', async (v) => {
    expect(await deriveSession(parseSessionSecret(v.secret), v.conversationId)).toBe(v.rid);
  });
  it.each(vectors.deriveRefused)('refused conversation id: $name', async (v) => {
    await expect(deriveSession(parseSessionSecret(v.secret), v.conversationId)).rejects.toMatchObject({ code: v.code });
  });
  // The server checks tokens, not the SDK: signing the same session again must give the token it accepts.
  it.each(vectors.verify.filter((v) => v.rid))('a token the server accepts: $name', async (v) => {
    const [, kid, rid, iat] = v.token.split('.');
    const secret = parseSessionSecret(v.secrets.find((s) => s.includes(`.${kid}.`))!);
    expect(await signSession(secret, rid!, Number(iat), v.subjectId)).toBe(v.token);
    expect(rid).toBe(v.rid);
  });
  it.each(vectors.verify.filter((v) => v.code === 'SESSION_INVALID' && v.token.split('.').length === 5))(
    'a token the server refuses is never what signing gives: $name',
    async (v) => {
      const [, kid, rid, iat] = v.token.split('.');
      const own = v.secrets.map(parseSessionSecret).find((s) => s.kid === kid);
      const ahead = Number(iat) > v.now + vectors.constants.maxAheadSeconds;
      if (own && !ahead) expect(await signSession(own, rid!, Number(iat), v.subjectId)).not.toBe(v.token);
      else expect(own === undefined || ahead).toBe(true);
    },
  );
  it('the placeholders are the shared ones', () => {
    expect([...CONVERSATION_ID_PLACEHOLDERS].sort()).toEqual([...vectors.constants.placeholders].sort());
  });
  it('a browser gets no signing', () => {
    for (const f of [browser.signConversation, browser.parseSessionSecret, browser.signSession, browser.deriveSession]) {
      expect(() => (f as () => unknown)()).toThrow(/never in a browser/);
    }
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', {});
    expect(() => parseSessionSecret(vectors.parseSecret[0]!.secret)).toThrow(/never in a browser/);
    vi.unstubAllGlobals();
  });
});

describe('sessions', () => {
  beforeEach(() => {
    vi.stubEnv('AUTESSA_SESSION_SECRET', '');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-16T12:00:00Z') });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  let starts = 0;
  const started = (): MockResponse => ({ json: { sessionId: `aafs1.k.${++starts}.1.s`, expiresAt: new Date(Date.now() + 8 * DAY).toISOString() } });
  const server = (inspect: (c: RecordedCall) => MockResponse = () => ({ json: { action: 'ALLOW', enforced: true } }), start: (c: RecordedCall) => MockResponse = started) => {
    starts = 0;
    const mock = mockFetch((c) => (c.url.pathname.endsWith('/session/start') ? start(c) : inspect(c)));
    const firewall = (options = {}) => new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep, maxAttempts: 1 }), { firewallId: 'fw_test', ...options });
    const of = (path: string) => mock.calls.filter((c) => c.url.pathname.endsWith(path)).map((c) => c.body as Record<string, unknown>);
    return { firewall, starts: () => of('/session/start'), inspects: () => of('/inspect'), of };
  };

  it('starts one session per conversation and person, and sends only signed ids', async () => {
    const s = server();
    const fw = s.firewall();
    await Promise.all([fw.checkInput('support-chat-1', 'a', { subjectId: 'ana' }), fw.checkOutput('support-chat-1', 'b', { subjectId: 'ana' })]);
    await fw.checkInput('support-chat-2', 'c', { subjectId: 'ana' });
    await fw.checkInput('support-chat-1', 'd');
    await fw.challenge.start({ sessionId: 'support-chat-1', subjectId: 'ana' });
    expect(s.starts()).toEqual([
      { conversationId: 'support-chat-1', subjectId: 'ana' },
      { conversationId: 'support-chat-2', subjectId: 'ana' },
      { conversationId: 'support-chat-1' },
    ]);
    expect(s.inspects().map((b) => b['sessionId'])).toEqual(['aafs1.k.1.1.s', 'aafs1.k.1.1.s', 'aafs1.k.2.1.s', 'aafs1.k.3.1.s']);
    expect(s.of('/challenge/start')[0]!['sessionId']).toBe('aafs1.k.1.1.s');
  });

  it('two conversations whose id and person join to the same text stay apart', async () => {
    const s = server();
    const fw = s.firewall();
    await fw.checkInput('support-chat', 'x', { subjectId: '1,a' });
    await fw.checkInput('support-chat","1', 'x', { subjectId: 'a' });
    expect(s.starts()).toHaveLength(2);
  });

  it('an id that is already signed is sent as it is', async () => {
    const s = server();
    await s.firewall().checkInput('aafs1.mine', 'x');
    expect(s.starts()).toEqual([]);
    expect(s.inspects()[0]!['sessionId']).toBe('aafs1.mine');
  });

  it('signs on this server when there is a secret', async () => {
    const v = vectors.derive[0]!;
    for (const how of ['option', 'env']) {
      const s = server();
      if (how === 'env') vi.stubEnv('AUTESSA_SESSION_SECRET', v.secret);
      await s.firewall(how === 'option' ? { sessions: { secret: v.secret } } : {}).checkInput(v.conversationId, 'x', { subjectId: 'ana' });
      expect(s.starts()).toEqual([]);
      const iat = Date.now() / 1000;
      expect(s.inspects()[0]!['sessionId']).toBe(await signSession(parseSessionSecret(v.secret), v.rid, iat, 'ana'));
    }
  });

  it('renews shortly before the end, and keeps the old id while Autessa cannot be reached', async () => {
    let down: MockResponse | undefined;
    const s = server(undefined, () => down ?? started());
    const fw = s.firewall({ sessions: { environment: 'SANDBOX' } });
    const id = async () => fw.sessions.get('support-chat-1');
    expect(await id()).toBe('aafs1.k.1.1.s');
    vi.setSystemTime(Date.now() + 7 * DAY);
    expect(await id()).toBe('aafs1.k.1.1.s');
    vi.setSystemTime(Date.now() + DAY - 30 * 60 * 1000);
    for (down of [{ error: new Error('down') }, { status: 429, json: { errorCode: 'SESSION_RATE_LIMITED', errors: ['Too many'] } }]) {
      expect(await id()).toBe('aafs1.k.1.1.s');
    }
    down = undefined;
    expect(await id()).toBe('aafs1.k.2.1.s');
    down = { error: new Error('down') };
    vi.setSystemTime(Date.now() + 9 * DAY);
    await expect(id()).rejects.toBeInstanceOf(ConnectionError);
    expect(s.starts()[0]).toEqual({ conversationId: 'support-chat-1', environment: 'SANDBOX' });
  });

  const refusal = (status: number, errorCode: string): MockResponse => ({ status, json: { errorCode, errors: ['refused'] } });

  it('an expired id is replaced once', async () => {
    const s = server((c) => ((c.body as { sessionId: string }).sessionId === 'aafs1.k.1.1.s' ? refusal(403, 'SESSION_EXPIRED') : { json: { action: 'ALLOW' } }));
    expect((await s.firewall().checkInput('support-chat-1', 'x')).action).toBe('ALLOW');
    expect(s.starts()).toHaveLength(2);

    const always = server(() => refusal(403, 'SESSION_EXPIRED'));
    await expect(always.firewall().checkInput('support-chat-1', 'x')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(always.inspects()).toHaveLength(2);

    const own = server(() => refusal(403, 'SESSION_EXPIRED'));
    await expect(own.firewall().checkInput('aafs1.mine', 'x')).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(own.inspects()).toHaveLength(1);
  });

  it.each([
    [400, 'SESSION_NOT_SIGNED'],
    [403, 'SESSION_INVALID'],
    [403, 'SESSION_SUBJECT_MISMATCH'],
    [403, 'SESSION_NEEDS_SUBJECT'],
    [503, 'SESSION_CHECK_UNAVAILABLE'],
  ])('%i %s is raised, never retried with a new session, and fail open does not apply', async (status, code) => {
    const s = server(() => refusal(status, code));
    const err = await s.firewall().checkInput('support-chat-1', 'x').catch((e: unknown) => e);
    expect(err).toMatchObject({ code, status });
    expect(failModeApplies(err)).toBe(false);
    expect(s.starts()).toHaveLength(1);
    expect(s.inspects()).toHaveLength(1);
  });

  it('a key without the permission is told which one', async () => {
    const s = server(undefined, () => ({ status: 403, json: { errors: ['Forbidden'] } }));
    const err = await s.firewall().checkInput('support-chat-1', 'x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionError);
    expect((err as Error).message).toContain('AAF_SESSION_START');
    expect(failModeApplies(err)).toBe(false);
    expect(s.inspects()).toEqual([]);
  });

  it('when a session cannot be started, nothing is sent with an unsigned id, and the next check tries again', async () => {
    let down = true;
    const s = server(undefined, () => (down ? { error: new Error('down') } : started()));
    const fw = s.firewall();
    const err = await fw.checkInput('support-chat-1', 'x').catch((e: unknown) => e);
    expect(failModeApplies(err)).toBe(true);
    expect(s.inspects()).toEqual([]);
    down = false;
    expect((await fw.checkInput('support-chat-1', 'x')).action).toBe('ALLOW');
  });

  it('a signal also ends the wait for a session, and the session is kept for the next check', async () => {
    let answer = (): void => {};
    const slow = new Promise<void>((r) => (answer = r));
    const calls: string[] = [];
    const fetch = async (url: string | URL | Request): Promise<Response> => {
      const path = new URL(String(url)).pathname;
      calls.push(path.split('/').pop()!);
      if (path.endsWith('/session/start')) await slow;
      return Response.json(path.endsWith('/session/start') ? { sessionId: 'aafs1.k.1.1.s' } : { action: 'ALLOW', enforced: true });
    };
    const fw = new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: fetch as typeof globalThis.fetch, maxAttempts: 1 }), { firewallId: 'fw_test' });
    const stop = new AbortController();
    const check = fw.checkInput('support-chat-1', 'x', { signal: stop.signal }).catch((e: unknown) => e);
    stop.abort(new DOMException('too slow', 'TimeoutError'));
    const err = await check;
    expect(err).toMatchObject({ name: 'TimeoutError' });
    expect(failModeApplies(err)).toBe(true);
    expect(calls).toEqual(['start']);
    answer();
    expect((await fw.checkInput('support-chat-1', 'x')).action).toBe('ALLOW');
    expect(calls).toEqual(['start', 'inspect']);
  });

  it('an answer with no session id is not trusted', async () => {
    const s = server(undefined, () => ({ json: {} }));
    const err = await s.firewall().checkInput('support-chat-1', 'x').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BAD_RESPONSE' });
    expect(failModeApplies(err)).toBe(false);
  });

  it.each(['demo', 'Web-Chat', 'undefined', '', '42', 'x'.repeat(1025), undefined, 12345678])('refuses the conversation id %s before any request', async (id) => {
    const s = server();
    await expect(s.firewall().checkInput(id as string, 'x')).rejects.toBeInstanceOf(ValidationError);
    expect(s.starts()).toEqual([]);
  });
});
