import { describe, expect, it } from 'vitest';
import { AutessaClient, NotFoundError } from '@autessa/core';
import { Firewall } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

/** handleChallenge: answer a challenge without the answer reaching the model, then rerun the original request. */

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

const ANSWER = 'lantern-7731';
const CHALLENGE = { challengeId: 'ch_1', methods: ['WORD_OF_DAY'], prompt: 'What is the word of the day?' };
const challengeVerdict = { action: 'CHALLENGE', enforced: true, reasons: ['VERIFICATION_REQUIRED'], challenge: CHALLENGE, eventId: 'evt_1' };

describe('handleChallenge', () => {
  it('USER_INPUT: verify gets the answer, the result does not, and the rerun of the message is allowed', async () => {
    const mock = mockFetch([
      { json: challengeVerdict },
      { json: { status: 'PASSED', attemptsLeft: 3 } },
      { json: { action: 'ALLOW', enforced: true } },
    ]);
    const fw = make(mock);
    const verdict = await fw.checkInput('conv-1', 'What is my balance?', { subjectId: 'member-1' });
    expect(verdict.action).toBe('CHALLENGE');

    const result = await fw.handleChallenge(verdict, ANSWER);
    expect(result).toEqual({ passed: true, proceed: true, status: 'PASSED', locked: false, pending: false, attemptsLeft: 3, duress: false, challengeId: 'ch_1' });
    expect(JSON.stringify(result)).not.toContain(ANSWER);

    const rerun = await fw.checkInput('conv-1', 'What is my balance?', { subjectId: 'member-1' });
    expect(rerun.action).toBe('ALLOW');

    expect(mock.calls.map((c) => c.url.pathname)).toEqual([
      '/clients/aaf/inspect',
      '/clients/aaf/challenge/verify',
      '/clients/aaf/inspect',
    ]);
    expect(mock.calls[1]!.body).toEqual({ challengeId: 'ch_1', answer: ANSWER });
    // The rerun is the original request, unchanged, and no inspect call ever carries the answer.
    expect(mock.calls[2]!.body).toEqual(mock.calls[0]!.body);
    for (const call of [mock.calls[0]!, mock.calls[2]!]) expect(JSON.stringify(call.body)).not.toContain(ANSWER);
  });

  it('TOOL_CALL: the held tool call is checked again after a pass, with the same name and arguments', async () => {
    const mock = mockFetch([
      { json: challengeVerdict },
      { json: { status: 'PASSED', attemptsLeft: 3 } },
      { json: { action: 'ALLOW', enforced: true } },
    ]);
    const fw = make(mock);
    const verdict = await fw.checkToolCall('conv-2', 'refund', { orderId: 'o-1', amount: 40 });
    const result = await fw.handleChallenge(verdict, ANSWER);
    expect(result.passed).toBe(true);
    const rerun = await fw.checkToolCall('conv-2', 'refund', { orderId: 'o-1', amount: 40 });
    expect(rerun.action).toBe('ALLOW');

    expect(mock.calls).toHaveLength(3);
    expect(mock.calls[0]!.body).toMatchObject({ sessionId: 'conv-2', phase: 'TOOL_CALL', toolName: 'refund', args: { orderId: 'o-1', amount: 40 } });
    expect(mock.calls[2]!.body).toEqual(mock.calls[0]!.body);
    expect(JSON.stringify(mock.calls[2]!.body)).not.toContain(ANSWER);
  });

  it('a wrong answer reports the tries left, and a lock says to stop', async () => {
    const mock = mockFetch([
      { json: { status: 'FAILED', attemptsLeft: 1 } },
      { json: { status: 'LOCKED', attemptsLeft: 0 } },
    ]);
    const fw = make(mock);
    expect(await fw.handleChallenge(challengeVerdict, 'wrong')).toEqual({
      passed: false, proceed: false, status: 'FAILED', locked: false, pending: false, attemptsLeft: 1, duress: false, challengeId: 'ch_1',
    });
    expect(await fw.handleChallenge(challengeVerdict, 'wrong again')).toMatchObject({ passed: false, proceed: false, status: 'LOCKED', locked: true, attemptsLeft: 0 });
  });

  it('PUSH_APPROVE still waiting is pending, not passed', async () => {
    const mock = mockFetch([{ json: { status: 'PENDING' } }]);
    const r = await make(mock).handleChallenge(CHALLENGE, '', { method: 'PUSH_APPROVE' });
    expect(r).toMatchObject({ passed: false, proceed: false, pending: true, locked: false });
    expect(r.attemptsLeft).toBeUndefined();
    expect(mock.calls[0]!.body).toEqual({ challengeId: 'ch_1', answer: '', method: 'PUSH_APPROVE' });
  });

  it('a duress answer passes, with duress set for the app only, and proceed is false', async () => {
    const mock = mockFetch([{ json: { status: 'PASSED', attemptsLeft: 3, duress: true } }]);
    const r = await make(mock).handleChallenge('ch_1', 'harbor');
    expect(r).toMatchObject({ passed: true, proceed: false, status: 'PASSED', locked: false, pending: false, duress: true });
  });

  it('an app that reruns on proceed does not run the tool after a duress answer', async () => {
    // With the server flag that refuses every challenge after duress off, a rerun could come back ALLOW.
    const mock = mockFetch([
      { json: challengeVerdict },
      { json: { status: 'PASSED', duress: true } },
      { json: { action: 'ALLOW', enforced: true } },
    ]);
    const fw = make(mock);
    let refunds = 0;
    const verdict = await fw.checkToolCall('conv-4', 'refund', { orderId: 'o-1' });
    const r = await fw.handleChallenge(verdict, 'harbor');
    if (r.proceed) {
      const again = await fw.checkToolCall('conv-4', 'refund', { orderId: 'o-1' });
      if (again.action === 'ALLOW') refunds++;
    }
    expect(r.passed).toBe(true);
    expect(refunds).toBe(0);
    expect(mock.calls).toHaveLength(2);
  });

  it('duress at a tool call: reported verified, the tool does not run, the model gets only "That isn\'t available right now."', async () => {
    const mock = mockFetch([
      { json: challengeVerdict },
      { json: { status: 'PASSED', attemptsLeft: 3, duress: true } },
    ]);
    const fw = make(mock);
    let refunds = 0;
    const refund = () => (refunds++, 'refunded o-1');
    const shown: string[] = [];

    // The documented loop: ask, answer, then act on the result.
    const verdict = await fw.checkToolCall('conv-3', 'refund', { orderId: 'o-1' });
    const r = await fw.handleChallenge(verdict, 'harbor');
    if (r.passed) shown.push('Thank you, you are verified.'); // what the person sees: the same as a real pass
    const toolResult = r.duress ? "That isn't available right now." : r.proceed ? refund() : 'Not verified.';

    expect(r.passed).toBe(true);
    expect(shown).toEqual(['Thank you, you are verified.']);
    expect(refunds).toBe(0);
    expect(toolResult).toBe("That isn't available right now.");
    expect(toolResult.toLowerCase()).not.toContain('duress');
    // No rerun: the session now counts as verified, so a rerun could come back allowed.
    expect(mock.calls.map((c) => c.url.pathname)).toEqual(['/clients/aaf/inspect', '/clients/aaf/challenge/verify']);
  });

  it('a spoken answer is sent as the transcript too', async () => {
    const mock = mockFetch([{ json: { status: 'PASSED' } }]);
    await make(mock).handleChallenge(CHALLENGE, 'lantern', { spoken: true });
    expect(mock.calls[0]!.body).toEqual({ challengeId: 'ch_1', answer: 'lantern', transcript: 'lantern' });
  });

  it('takes the verdict, its challenge, or the ID', async () => {
    const mock = mockFetch([{ json: { status: 'PASSED' } }, { json: { status: 'PASSED' } }, { json: { status: 'PASSED' } }]);
    const fw = make(mock);
    await fw.handleChallenge(challengeVerdict, 'a');
    await fw.handleChallenge(CHALLENGE, 'a');
    await fw.handleChallenge('ch_1', 'a');
    expect(mock.calls.map((c) => (c.body as { challengeId: string }).challengeId)).toEqual(['ch_1', 'ch_1', 'ch_1']);
  });

  it('refuses a verdict with no challenge ID without calling the server, and the error has no answer', async () => {
    const mock = mockFetch([]);
    const fw = make(mock);
    for (const source of [{ action: 'CHALLENGE' }, { challenge: {} }, '', '  ']) {
      const err = await fw.handleChallenge(source as never, ANSWER).catch((e: Error) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect((err as Error).message).not.toContain(ANSWER);
    }
    expect(mock.calls).toHaveLength(0);
  });

  it('refuses an answer that is not a string without calling the server, so no failed attempt is counted', async () => {
    const mock = mockFetch([]);
    const fw = make(mock);
    for (const answer of [undefined, null, 1234, { word: 'x' }]) {
      const err = await fw.handleChallenge('ch_1', answer as never).catch((e: Error) => e);
      expect(err).toBeInstanceOf(TypeError);
    }
    expect(mock.calls).toHaveLength(0);
  });

  it('an expired challenge raises NotFoundError without the answer in it', async () => {
    const mock = mockFetch([{ status: 404, json: { errors: ["This challenge has expired or doesn't exist. Start a new one."] } }]);
    const err = await make(mock).handleChallenge('ch_old', ANSWER).catch((e: Error) => e);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(JSON.stringify({ message: (err as Error).message, ...(err as object) })).not.toContain(ANSWER);
  });
});
