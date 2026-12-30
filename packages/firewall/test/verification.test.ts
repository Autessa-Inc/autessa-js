import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutessaClient } from '@autessa/core';
import { decide, failModeApplies, Firewall, isNeverMind, type VerifyAnswer, type VerifyQuestion } from '../src/index';
import { scenarioAnswer, scenarioServer, type ScenarioCall, type ScenarioExpectation, type ScenarioReply } from '../src/testing';

const says = (expect: ScenarioExpectation): ScenarioReply => (call: ScenarioCall) => scenarioAnswer({ send: call.body, expect });
const HELD = says({ action: 'VERIFY_FIRST', reasons: ['AUTH_REQUIRED'] });
const ALLOW = says({ action: 'ALLOW' });

function setUp(answers: ScenarioReply[], verify: (Record<string, unknown> | 'EXPIRED')[] = []) {
  const server = scenarioServer(answers, { verify });
  const firewall = new Firewall(new AutessaClient({ apiKey: 'k:s', fetch: server.fetch, maxAttempts: 1 }), { firewallId: 'fw_test' });
  const verified = (): unknown[] => server.calls.filter((c) => c.path === '/clients/aaf/challenge/verify').map((c) => c.body);
  return { server, firewall, verified };
}
const CONVERSATION = 'support-chat-42';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('handleChallenge', () => {
  it('sends the answer once and says how it went, never the answer itself', async () => {
    const until = '2026-12-25T22:50:55Z';
    const { firewall, verified } = setUp([], [{ status: 'PASSED' }, { status: 'FAILED', attemptsLeft: 1 }, { status: 'LOCKED', attemptsLeft: 0, until }, 'EXPIRED', { status: 'SHRUG' }]);
    const of = (answer: string) => firewall.handleChallenge('ch_1', answer);
    expect(await of('lantern')).toEqual({ passed: true, status: 'PASSED', locked: false, expired: false, challengeId: 'ch_1' });
    expect(await of('candle')).toMatchObject({ passed: false, attemptsLeft: 1 });
    expect(await of('candle')).toMatchObject({ passed: false, locked: true, attemptsLeft: 0, until });
    expect(await of('late')).toEqual({ passed: false, status: 'EXPIRED', locked: false, expired: true, challengeId: 'ch_1' });
    expect(await of('odd')).toMatchObject({ passed: false, status: 'SHRUG', locked: false, expired: false });
    expect(verified()).toHaveLength(5);
  });

  it('takes the verdict, its challenge or its ID, and refuses anything else before it sends', async () => {
    const { firewall, verified } = setUp([HELD]);
    const verdict = await firewall.checkToolCall(CONVERSATION, 'refund');
    await firewall.handleChallenge(verdict, 'one two three', { spoken: true });
    await firewall.handleChallenge(verdict.challenge!, '123456', { method: 'AUTHENTICATOR_CODE' });
    const challengeId = verdict.challenge!.challengeId;
    expect(verified()).toEqual([
      { challengeId, answer: 'one two three', transcript: 'one two three' },
      { challengeId, answer: '123456', method: 'AUTHENTICATOR_CODE' },
    ]);
    await expect(firewall.handleChallenge({}, 'x')).rejects.toBeInstanceOf(TypeError);
    await expect(firewall.handleChallenge('ch_1', undefined as never)).rejects.toBeInstanceOf(TypeError);
    expect(verified()).toHaveLength(2);
  });

  it('an answer that got no reply is never sent a second time, because it could count twice', async () => {
    let tries = 0;
    const down = (async () => (tries++, new Response('{}', { status: 503 }))) as typeof fetch;
    const firewall = new Firewall(new AutessaClient({ apiKey: 'k:s', fetch: down, sleep: async () => {} }), { firewallId: 'fw_test' });
    await expect(firewall.handleChallenge('ch_1', 'lantern')).rejects.toMatchObject({ status: 503 });
    expect(tries).toBe(1);
  });
});

describe('never mind', () => {
  it.each(['Never mind.', 'nevermind', 'CANCEL', ' forget it! ', 'cancel that'])('%s', (said) => expect(isNeverMind(said)).toBe(true));
  it.each(['lantern', '123456', 'never', 'cancel my order for the lamp', ''])('not: %s', (said) => expect(isNeverMind(said)).toBe(false));
});

describe('checkWithVerification', () => {
  it('the question has what the app has to show, and what changed since the last one', async () => {
    const { firewall } = setUp([HELD, ALLOW], [{ status: 'FAILED', attemptsLeft: 1 }, { status: 'PASSED' }]);
    const questions: VerifyQuestion[] = [];
    const said = ['candle', 'lantern'];
    const r = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), {
      toolName: 'refund',
      ask: (q) => (questions.push(q), said.shift()),
    });
    expect(r).toMatchObject({ verification: 'PASSED', decision: { proceed: true } });
    expect(questions[0]).toMatchObject({ prompt: 'What is the word of the day?', methods: ['WORD_OF_THE_DAY'], attemptsLeft: 2, toolName: 'refund' });
    expect(questions[0]!.expiresAt).toBeTruthy();
    expect(questions[0]).not.toHaveProperty('again');
    expect(questions[1]).toMatchObject({ again: 'WRONG_ANSWER', attemptsLeft: 1, challengeId: questions[0]!.challengeId });
  });

  it('a code that was used before: the question says to wait for the next one', async () => {
    const { firewall } = setUp([HELD, ALLOW], [{ status: 'FAILED', attemptsLeft: 1, reason: 'CODE_ALREADY_USED' }, { status: 'PASSED' }]);
    const questions: VerifyQuestion[] = [];
    await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), { ask: (q) => (questions.push(q), 'lantern') });
    expect(questions[1]).toMatchObject({
      again: 'CODE_ALREADY_USED', attemptsLeft: 1, prompt: 'That code was already used. Wait for the next one. What is the word of the day?',
    });
  });

  it('spoken answers go as a transcript, and the digits from the keypad do not', async () => {
    const { firewall, verified } = setUp([HELD, ALLOW, HELD, ALLOW]);
    const check = () => firewall.checkToolCall(CONVERSATION, 'refund', {}, { voice: true });
    await firewall.checkWithVerification(check, { voice: true, ask: () => 'lantern' });
    await firewall.checkWithVerification(check, { voice: true, ask: () => ({ answer: '123456', spoken: false, method: 'AUTHENTICATOR_CODE' }) });
    expect(verified()).toEqual([
      { challengeId: expect.any(String), answer: 'lantern', transcript: 'lantern' },
      { challengeId: expect.any(String), answer: '123456', method: 'AUTHENTICATOR_CODE' },
    ]);
  });

  it('nobody answers: the question ends when it expires, and the step stays stopped', async () => {
    vi.useFakeTimers();
    const { firewall, verified } = setUp([HELD]);
    let signal: AbortSignal | undefined;
    const running = firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), {
      ask: (q) => ((signal = q.signal), new Promise<VerifyAnswer>(() => {})),
    });
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    const r = await running;
    expect(r).toMatchObject({ verification: 'EXPIRED', decision: { proceed: false } });
    expect(signal!.aborted).toBe(true);
    expect(verified()).toHaveLength(0);
  });

  it('a clock that runs ahead does not skip the question', async () => {
    const past = says({ action: 'VERIFY_FIRST', fields: { challenge: { challengeId: 'ch_1', expiresAt: '2020-01-01T00:00:00Z' } } });
    const { firewall } = setUp([past, ALLOW]);
    const r = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), { ask: () => 'lantern' });
    expect(r.verification).toBe('PASSED');
  });

  it('two calls that wait side by side: one question, and both run after it', async () => {
    const { firewall, server } = setUp([HELD, HELD, ALLOW, ALLOW]);
    let asked = 0;
    const run = (id: string) =>
      firewall.runTool(CONVERSATION, { name: 'refund', args: { id }, run: () => 'done' }, { subjectId: 'ana', ask: async () => (asked++, 'lantern') });
    const [a, b] = await Promise.all([run('1'), run('2')]);
    expect([a!.ok, b!.ok, asked]).toEqual([true, true, 1]);
    expect(server.sends().filter((s) => s === 'verify')).toHaveLength(1);
  });

  it('people in different conversations never wait for each other', async () => {
    const { firewall } = setUp([HELD, HELD, ALLOW]);
    const hanging = firewall.runTool('support-chat-1', { name: 'refund', run: () => 1 }, { ask: () => new Promise<VerifyAnswer>(() => {}) });
    const other = await firewall.runTool('support-chat-2', { name: 'refund', run: () => 2 }, { ask: () => 'lantern' });
    expect(other.ok).toBe(true);
    void hanging;
  });

  it.each([
    ['the app gives up', (): VerifyAnswer => { throw new DOMException('x', 'TimeoutError'); }],
    ['the app breaks', (): VerifyAnswer => { throw new Error('no dialog'); }],
    ['the answer makes no sense', (): VerifyAnswer => ({ answer: 7 }) as never],
  ])('%s: the step stays held, and failing open does not count', async (_name, ask) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { firewall } = setUp([HELD]);
    const err = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), { ask }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'STEP_STILL_HELD' });
    expect(failModeApplies(err)).toBe(false);
    const { firewall: again } = setUp([HELD]);
    let ran = 0;
    const r = await again.runTool(CONVERSATION, { name: 'refund', run: () => ran++ }, { ask, failOpen: true });
    expect([r.ok, r.ran, ran]).toEqual([false, false, 0]);
  });

  it('the caller stops waiting', async () => {
    const { firewall } = setUp([HELD]);
    const stop = new AbortController();
    const running = firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), {
      signal: stop.signal,
      ask: () => (setTimeout(() => stop.abort(), 1), new Promise<VerifyAnswer>(() => {})),
    });
    await expect(running).rejects.toMatchObject({ code: 'STEP_STILL_HELD' });
  });

  it('a server that asks forever is not followed forever', async () => {
    const { firewall } = setUp(Array.from({ length: 200 }, () => HELD));
    let asked = 0;
    const r = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), { ask: () => (asked++, 'lantern') });
    expect(r.decision.proceed).toBe(false);
    expect(asked).toBeLessThan(50);
  });
});

it('the answer comes in another request: the challenge is answered, and the same call then runs', async () => {
  const { firewall } = setUp([HELD, ALLOW, ALLOW]);
  const tool = { name: 'refund', args: { id: 1 }, run: () => 'done' };
  let challengeId = '';
  const first = await firewall.runTool(CONVERSATION, tool, { onVerdict: (v) => (challengeId = v.challenge?.challengeId ?? challengeId) });
  expect(first).toMatchObject({ ok: false, ran: false, text: expect.stringContaining('Once they have verified, try the same call again') });
  expect((await firewall.handleChallenge(challengeId, 'lantern')).passed).toBe(true);
  expect(await firewall.runTool(CONVERSATION, tool)).toMatchObject({ ok: true, result: 'done' });
});

it('a decision never says to go ahead just because somebody passed', async () => {
  const { firewall } = setUp([HELD, says({ action: 'BLOCK', reasons: ['TOOL_WITHHELD'] })]);
  const { verdict, decision } = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'refund'), { ask: () => 'lantern' });
  expect(decision.proceed).toBe(false);
  expect(decide(verdict)).toEqual(decision);
});
