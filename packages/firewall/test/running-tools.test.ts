import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutessaClient } from '@autessa/core';
import { decide, failModeApplies, Firewall, RESULT_NOT_KEPT, UNCHECKED_CALL, UNCHECKED_RESULT, WaitingResults, type InspectResponse, type RunToolOptions, type VerifiedCheck, type WaitingCall } from '../src/index';
import { HeldSteps, MAX_HELD_CHARS, MAX_HELD_CONVERSATIONS, type HeldStep } from '../src/held';
import { MAX_WAITING, MAX_WAITING_CHARS, MAX_WAITING_PER_CONVERSATION, WAITING_MS } from '../src/waiting';
import { scenarioAnswer, scenarioServer, type ScenarioCall, type ScenarioExpectation, type ScenarioReply } from '../src/testing';
import { mockFetch, TEST_KEY, type MockResponse } from '../../core/test/mockFetch';

const says = (expect: ScenarioExpectation): ScenarioReply => (call: ScenarioCall) => scenarioAnswer({ send: call.body, expect });
const ALLOW = says({ action: 'ALLOW' });
const OVER = says({ action: 'VERIFY_FIRST', reasons: ['DISCLOSURE_LIMIT'], waits: true });
const CONVERSATION = 'support-chat-42';

beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setUp(answers: ScenarioReply[]) {
  const server = scenarioServer(answers);
  return { server, firewall: new Firewall(new AutessaClient({ apiKey: 'k:s', fetch: server.fetch, maxAttempts: 1 }), { firewallId: 'fw_test' }) };
}

describe('results that wait', () => {
  const call = (n: number | string, conversationId = CONVERSATION): WaitingCall => ({ conversationId, toolName: 'list', args: { n } });
  const out = async (w: WaitingResults, c: WaitingCall) => (await w.release(c, async (result) => ({ released: true, value: result })))?.value;

  it('belong to one call: the conversation, the person, the agent, the server, the tool and its arguments', async () => {
    const w = new WaitingResults();
    const mine: WaitingCall = { conversationId: 'c-1', subjectId: 'ana', firewallId: 'fw_1', toolServer: 's', toolName: 'list', args: { a: 1, b: [{ c: 2, d: null }] } };
    expect(w.keep(mine, 'secret')).toBe(true);
    for (const other of [
      { conversationId: 'c-2' }, { subjectId: 'ben' }, { subjectId: undefined }, { firewallId: 'fw_2' }, { toolServer: undefined }, { toolName: 'lists' },
      { args: { a: 1 } }, { args: { a: '1', b: [{ c: 2, d: null }] } }, { args: { a: 1, b: [{ c: 2 }] } }, { args: undefined },
    ]) expect(w.has({ ...mine, ...other })).toBe(false);
    expect(w.has({ ...mine, args: { b: [{ d: null, c: 2 }], a: 1 } })).toBe(true);
    expect(await out(w, mine)).toBe('secret');
    expect(w.has(mine)).toBe(false);
  });

  it('are few, small and short-lived', () => {
    vi.useFakeTimers();
    const w = new WaitingResults();
    for (let n = 0; n < MAX_WAITING_PER_CONVERSATION; n++) expect(w.keep(call(n), n)).toBe(true);
    expect(w.keep(call('one more'), 1)).toBe(false);
    expect(w.keep(call(0), 'again')).toBe(true); // the same call is already there
    expect(w.keep(call(0, 'other-chat'), 'x'.repeat(MAX_WAITING_CHARS))).toBe(false);
    expect(w.keep(call(1, 'other-chat'), 1n)).toBe(false); // can't be sent, so it can't be asked about
    for (let n = 0; n < MAX_WAITING; n++) w.keep(call(0, `chat-${n}`), n);
    expect(w.has(call(0))).toBe(false); // the oldest went first
    expect(w.has(call(0, `chat-${MAX_WAITING - 1}`))).toBe(true);
    vi.advanceTimersByTime(WAITING_MS);
    expect(w.has(call(0, `chat-${MAX_WAITING - 1}`))).toBe(false);
  });

  it('are asked about by one caller at a time, and handed out once', async () => {
    const w = new WaitingResults();
    w.keep(call(1), 'r');
    let asking = 0;
    const ask = async () => {
      expect(++asking).toBe(1);
      await new Promise((r) => setTimeout(r, 1));
      asking--;
      return { released: true, value: 'handed out' };
    };
    expect(await Promise.all([w.release(call(1), ask), w.release(call(1), ask)])).toEqual([{ value: 'handed out' }, undefined]);
  });

  it('one that breaks while it is asked about goes on waiting', async () => {
    const w = new WaitingResults();
    w.keep(call(1), 'r');
    await expect(w.release(call(1), async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await out(w, call(1))).toBe('r');
  });
});

describe('runTool', () => {
  it('the same call twice at once, with a result that waits: it is given out once, and the other runs', async () => {
    const { firewall } = setUp([ALLOW, OVER]);
    let ran = 0;
    const tool = { name: 'list', args: { ward: 3 }, run: () => ++ran };
    expect((await firewall.runTool(CONVERSATION, tool)).waits).toBe(true);
    const both = await Promise.all([firewall.runTool(CONVERSATION, tool), firewall.runTool(CONVERSATION, tool)]);
    expect(both.map((r) => r.ok)).toEqual([true, true]);
    expect(both.map((r) => r.result).sort()).toEqual([1, 2]);
    expect(ran).toBe(2);
  });

  it('a result that is too large to keep is held back, and the model reads why', async () => {
    const { firewall } = setUp([ALLOW, OVER]);
    const r = await firewall.runTool(CONVERSATION, { name: 'list', run: () => 'x'.repeat(MAX_WAITING_CHARS) });
    expect(r).toMatchObject({ ok: false, ran: true, waits: false, text: expect.stringContaining('Ask for fewer records') });
  });

  it('a tool that changes its arguments does not change what is checked, kept or remembered', async () => {
    const { firewall, server } = setUp([ALLOW, OVER, ALLOW, ALLOW]);
    const tool = { name: 'list', args: { ward: 3 }, run: (a: Record<string, unknown>) => ((a['ward'] = 9), 'r') };
    expect((await firewall.runTool(CONVERSATION, tool)).args).toEqual({ ward: 3 });
    const again = await firewall.runTool(CONVERSATION, { ...tool, args: { ward: 3 } });
    expect(again).toMatchObject({ ok: true, ran: false, result: 'r' });
    expect(server.inspected().map((b) => b['args'])).toEqual(Array(4).fill({ ward: 3 }));
  });

  it('every request says which agent, person, server and phone call it is about, and results say what the tool ran with', async () => {
    const { firewall, server } = setUp([says({ action: 'REDACT', args: { note: '[REDACTED]' } }), ALLOW]);
    await firewall.runTool(CONVERSATION, { name: 'note', args: { note: 'secret' }, run: () => ({ ok: 1 }) }, { subjectId: 'ana', toolServer: 'crm', callId: 'CA1', voice: true });
    const about = { firewallId: 'fw_test', subjectId: 'ana', toolServer: 'crm', callId: 'CA1', voice: true, toolName: 'note' };
    expect(server.inspected()).toEqual([
      { ...about, sessionId: expect.any(String), phase: 'TOOL_CALL', args: { note: 'secret' } },
      { ...about, sessionId: expect.any(String), phase: 'TOOL_RESULT', args: { note: '[REDACTED]' }, result: { ok: 1 } },
    ]);
  });

  it("the tool's own error is passed on, and nothing waits", async () => {
    const { firewall } = setUp([ALLOW]);
    await expect(firewall.runTool(CONVERSATION, { name: 'list', run: () => { throw new Error('the database is down'); } })).rejects.toThrow('the database is down');
  });
});

describe('giving up during a check', () => {
  /** The connection is lost at the check of `phase`, and the caller gives up just then when `reason` is set. */
  const lostAt = (phase: string, reason?: DOMException) => {
    const caller = new AbortController();
    const server = scenarioServer([ALLOW]);
    const fetch: typeof server.fetch = (url, init) => {
      if ((JSON.parse(String(init?.body ?? '{}')) as { phase?: string }).phase !== phase) return server.fetch(url, init);
      if (reason) {
        caller.abort(reason);
        // As fetch does for a request that is aborted.
        return Promise.reject(new DOMException('This operation was aborted', 'AbortError'));
      }
      return Promise.reject(new TypeError('fetch failed'));
    };
    const run = vi.fn(() => 'done');
    const firewall = new Firewall(new AutessaClient({ apiKey: 'k:s', fetch, maxAttempts: 1 }), { firewallId: 'fw_test' });
    return { run, ran: firewall.runTool(CONVERSATION, { name: 'refund', args: {}, run }, { failOpen: true, signal: caller.signal }) };
  };

  it('fails open only for a caller who still waits', async () => {
    expect(await lostAt('TOOL_CALL').ran).toMatchObject({ ok: true, ran: true });
    expect(await lostAt('TOOL_RESULT').ran).toMatchObject({ ok: true, result: 'done' });
  });

  it.each([new DOMException('stop', 'AbortError'), new DOMException('too slow', 'TimeoutError')])('never lets the tool, or its result, go on without a check: %s', async (reason) => {
    const call = lostAt('TOOL_CALL', reason);
    expect(await call.ran).toMatchObject({ ok: false, ran: false, text: UNCHECKED_CALL });
    expect(call.run).not.toHaveBeenCalled();
    const held = await lostAt('TOOL_RESULT', reason).ran;
    expect(held).toMatchObject({ ok: false, ran: true, waits: true, text: UNCHECKED_RESULT });
    expect(held).not.toHaveProperty('result');
  });
});

describe('runTool with a call that was already checked', () => {
  const ARGS = { note: 'AKIAIOSFODNN7EXAMPLE' };
  const CHANGED = { note: '[REDACTED AWS access key]' };
  /** Checks the call as an adapter does, then runs it with that. */
  async function runChecked(answers: ScenarioReply[], options: RunToolOptions = {}, change: (c: VerifiedCheck) => VerifiedCheck = (c) => c) {
    const { firewall, server } = setUp(answers);
    const checked = change(
      await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'send_note', ARGS), { canChangeArgs: true, conversationId: CONVERSATION, ...(options.ask ? { ask: options.ask } : {}) }),
    );
    const ran: unknown[] = [];
    const seen: string[] = [];
    const run = await firewall.runTool(CONVERSATION, { name: 'send_note', args: ARGS, run: (a) => (ran.push(a), 'sent') }, { onVerdict: (_v, phase) => void seen.push(phase), ...options, checked });
    return { run, ran, seen, server, firewall };
  }

  it('does not check it again, and runs it with the arguments that check gave', async () => {
    const { run, ran, seen, server } = await runChecked([says({ action: 'REDACT', args: CHANGED }), ALLOW]);
    expect(run).toEqual({ ok: true, result: 'sent', args: CHANGED, ran: true, waits: false });
    expect(ran).toEqual([CHANGED]);
    expect(server.sends()).toEqual(['TOOL_CALL', 'TOOL_RESULT']);
    expect(seen).toEqual(['TOOL_RESULT']);
    // Your own option, not a field of the request.
    expect(server.inspected()[1]).toMatchObject({ phase: 'TOOL_RESULT', args: CHANGED });
    expect(server.inspected()[1]).not.toHaveProperty('checked');
  });

  it('one that does not proceed is a stopped call, with how verifying went and why they can not', async () => {
    const blocked = await runChecked([says({ action: 'BLOCK' })]);
    expect(blocked.run).toMatchObject({ ok: false, ran: false, waits: false, text: "This can't be done." });
    const declined = await runChecked([says({ action: 'VERIFY_FIRST' })], { ask: () => null });
    expect(declined.run).toMatchObject({ ok: false, ran: false, verification: 'DECLINED' });
    const nobody = await runChecked([says({ action: 'VERIFY_FIRST', cantVerify: 'NO_METHOD' })]);
    expect(nobody.run).toMatchObject({ ok: false, ran: false, cantVerify: { code: 'NO_METHOD' } });
    for (const { ran, server } of [blocked, declined, nobody]) expect([ran, server.sends().filter((s) => s === 'TOOL_RESULT')]).toEqual([[], []]);
  });

  it('passes on that they verified for the call', async () => {
    const { run } = await runChecked([says({ action: 'VERIFY_FIRST' }), ALLOW, ALLOW], { ask: () => 'lantern' });
    expect(run).toMatchObject({ ok: true, ran: true, verification: 'PASSED' });
  });

  it('its result can still wait, and the same call gets it without running again', async () => {
    const { run, ran, firewall } = await runChecked([ALLOW, OVER]);
    expect(run).toMatchObject({ ok: false, ran: true, waits: true });
    const checked = await firewall.checkWithVerification(() => firewall.checkToolCall(CONVERSATION, 'send_note', ARGS), { canChangeArgs: true });
    const again = await firewall.runTool(CONVERSATION, { name: 'send_note', args: ARGS, run: (a) => ran.push(a) }, { checked });
    expect(again).toMatchObject({ ok: true, result: 'sent', ran: false });
    expect(ran).toHaveLength(1);
  });

  it('never runs when the key that signs requests is wrong, also with failOpen', async () => {
    const server = scenarioServer([]);
    const client = new AutessaClient({ apiKey: 'k:s', fetch: server.fetch, maxAttempts: 1, requestSigningKey: 'no-such-key.json' });
    const run = vi.fn();
    const r = await new Firewall(client, { firewallId: 'fw_test' }).runTool(CONVERSATION, { name: 'refund', run }, { failOpen: true });
    expect(r).toMatchObject({ ok: false, ran: false, text: UNCHECKED_CALL, error: { code: 'invalid_signing_key' } });
    expect(run).not.toHaveBeenCalled();
    expect(server.sends()).toEqual([]);
  });

  it('never runs for a caller who gave up, also with failOpen', async () => {
    const { run, ran } = await runChecked([ALLOW], { signal: AbortSignal.abort(), failOpen: true });
    expect(run).toMatchObject({ ok: false, ran: false, text: UNCHECKED_CALL });
    expect(ran).toEqual([]);
  });

  it('one that was decided for code that can not change arguments stops a call that has to be changed', async () => {
    const { ran } = await runChecked([says({ action: 'REDACT', args: CHANGED })], {}, (c) => ({ ...c, decision: decide(c.verdict) }));
    expect(ran).toEqual([]);
  });

  it('the text for a result that can not be kept is exported', async () => {
    const { firewall } = setUp([ALLOW, OVER]);
    const run = await firewall.runTool(CONVERSATION, { name: 'list', run: () => 'x'.repeat(MAX_WAITING_CHARS) });
    expect(run).toMatchObject({ ok: false, waits: false, text: RESULT_NOT_KEPT });
  });
});

describe('toolsToOffer', () => {
  const tools = [{ name: 'search', server: 'web' }, { name: 'search', server: 'files' }, { name: 'hours', extra: 'kept' }];

  it('leaves out only the withheld one, by server and name, and gives back your own objects', async () => {
    const { firewall, server } = setUp([says({ action: 'BLOCK', withheld: ['web/search'] })]);
    expect(await firewall.toolsToOffer(CONVERSATION, tools)).toEqual([tools[1], tools[2]]);
    expect(server.inspected()[0]!['tools']).toEqual([{ name: 'search', server: 'web' }, { name: 'search', server: 'files' }, { name: 'hours' }]);
  });

  it('sends the list again only for a new conversation, a changed list or changed settings', async () => {
    const at = (configVersion: number, more: object = {}): ScenarioReply => says({ action: 'ALLOW', fields: { configVersion }, ...more });
    const { firewall, server } = setUp([at(1), at(1), at(1), at(1), at(2), at(2, { action: 'BLOCK', withheld: ['hours'] })]);
    const lists = () => server.sends().filter((s) => s === 'TOOL_DEFINITIONS').length;
    await firewall.toolsToOffer(CONVERSATION, tools);
    await firewall.toolsToOffer(CONVERSATION, tools);
    expect(lists()).toBe(1);
    await firewall.toolsToOffer('support-chat-43', tools);
    await firewall.toolsToOffer(CONVERSATION, tools.slice(1));
    expect(lists()).toBe(3);
    await firewall.checkInput(CONVERSATION, 'hi');
    await firewall.toolsToOffer(CONVERSATION, tools.slice(1));
    expect(lists()).toBe(3);
    await firewall.checkInput(CONVERSATION, 'the settings changed meanwhile');
    expect(await firewall.toolsToOffer(CONVERSATION, tools.slice(1))).toEqual([tools[1]]);
    expect(lists()).toBe(4);
  });

  it('splits a long list, and offers nothing when any part is not understood', async () => {
    const many = Array.from({ length: 450 }, (_, n) => ({ name: `t${n}` }));
    const { firewall, server } = setUp([ALLOW, says({ action: 'BLOCK', withheld: ['t250'] }), ALLOW]);
    expect(await firewall.toolsToOffer(CONVERSATION, many)).toHaveLength(449);
    expect(server.inspected().map((b) => (b['tools'] as unknown[]).length)).toEqual([200, 200, 50]);
    const odd = setUp([ALLOW, { status: 200, json: { action: 'HM', enforced: true, withheldTools: ['t1'] } }, ALLOW]);
    expect(await odd.firewall.toolsToOffer(CONVERSATION, many)).toEqual([]);
  });

  it('is sent again when the settings changed between two parts of it', async () => {
    const many = Array.from({ length: 201 }, (_, n) => ({ name: `t${n}` }));
    const at = (configVersion: number, more: object = {}): ScenarioReply => says({ action: 'ALLOW', fields: { configVersion }, ...more });
    const { firewall, server } = setUp([at(1), at(2), at(2, { action: 'BLOCK', withheld: ['t0'] }), at(2)]);
    expect(await firewall.toolsToOffer(CONVERSATION, many)).toHaveLength(201);
    expect(await firewall.toolsToOffer(CONVERSATION, many)).toHaveLength(200);
    expect(await firewall.toolsToOffer(CONVERSATION, many)).toHaveLength(200);
    expect(server.sends().filter((s) => s === 'TOOL_DEFINITIONS')).toHaveLength(4);
  });

  it('tells onVerdict what each list that is really sent was answered', async () => {
    const many = Array.from({ length: 201 }, (_, n) => ({ name: `t${n}` }));
    const { firewall, server } = setUp([says({ action: 'BLOCK', withheld: ['t0'] }), ALLOW]);
    const seen: [InspectResponse, string][] = [];
    const onVerdict = (verdict: InspectResponse, phase: string): void => void seen.push([verdict, phase]);
    await firewall.toolsToOffer(CONVERSATION, many, { onVerdict });
    await firewall.toolsToOffer(CONVERSATION, many, { onVerdict });
    expect(seen.map(([v, phase]) => [v.action, v.withheldTools, phase])).toEqual([['BLOCK', ['t0'], 'TOOL_DEFINITIONS'], ['ALLOW', [], 'TOOL_DEFINITIONS']]);
    for (const body of server.inspected()) expect(body).not.toHaveProperty('onVerdict');
  });

  it('a list that could not be checked is not remembered', async () => {
    const { firewall } = setUp([{ down: true }, ALLOW]);
    await expect(firewall.toolsToOffer(CONVERSATION, tools)).rejects.toMatchObject({ code: 'connection_error' });
    expect(await firewall.toolsToOffer(CONVERSATION, tools)).toHaveLength(3);
  });
});

describe('a step that was held', () => {
  const HOLD = says({ action: 'VERIFY_FIRST', reasons: ['AUTH_REQUIRED'] });
  const step: HeldStep = { phase: 'TOOL_CALL', conversationId: 'c-1', subjectId: 'ana', firewallId: 'fw_1', toolServer: 's', toolName: 'refund', args: { a: 1, b: 2 } };

  it('is one call: the conversation, the person, the agent, the server, the tool and its arguments', () => {
    const held = new HeldSteps();
    held.hold(step);
    expect(held.has({ ...step, args: { b: 2, a: 1 } })).toBe(true);
    for (const other of [
      { phase: 'TOOL_RESULT' }, { conversationId: 'c-2' }, { subjectId: 'ben' }, { firewallId: 'fw_2' }, { toolServer: undefined }, { toolName: 'refunds' }, { args: { a: 1 } },
    ]) expect(held.has({ ...step, ...other })).toBe(false);
    held.release(step);
    expect(held.has(step)).toBe(false);
  });

  it('takes little memory: a conversation with too many counts as held as a whole, and the oldest conversation goes first', () => {
    const held = new HeldSteps();
    const long = 'x'.repeat(MAX_HELD_CHARS / 4);
    for (let n = 0; n < 5; n++) held.hold({ ...step, args: { n, long } });
    expect(held.has({ ...step, toolName: 'another' })).toBe(true);
    held.release(step);
    expect(held.has({ ...step, args: { n: 1, long } })).toBe(true);
    expect(held.has({ ...step, conversationId: 'c-2' })).toBe(false);
    for (let n = 0; n < MAX_HELD_CONVERSATIONS; n++) held.hold({ ...step, conversationId: `chat-${n}` });
    expect(held.has(step)).toBe(false);
    expect(held.has({ ...step, conversationId: 'chat-0' })).toBe(true);
  });

  it('no fail setting counts for it when it is checked again, whoever does the check', async () => {
    const { firewall } = setUp([HOLD, { down: true }, { down: true }, { down: true }]);
    await firewall.checkToolCall(CONVERSATION, 'refund', { a: 1 }, { subjectId: 'ana' });
    const again = await firewall.checkToolCall(CONVERSATION, 'refund', { a: 1 }, { subjectId: 'ana' }).catch((e: unknown) => e);
    expect(again).toMatchObject({ code: 'STEP_STILL_HELD', cause: { code: 'connection_error' } });
    expect(failModeApplies(again)).toBe(false);
    const other = await firewall.checkToolCall(CONVERSATION, 'refund', { a: 2 }, { subjectId: 'ana' }).catch((e: unknown) => e);
    expect(failModeApplies(other)).toBe(true);
    const late = AbortSignal.timeout(1);
    const slow = await firewall.checkToolCall(CONVERSATION, 'refund', { a: 1 }, { subjectId: 'ana', signal: late }).catch((e: unknown) => e);
    expect(failModeApplies(slow)).toBe(false);
  });

  it('the model reads that the person said no, so it does not ask again at once', async () => {
    const { firewall } = setUp([HOLD]);
    const r = await firewall.runTool(CONVERSATION, { name: 'refund', run: () => 1 }, { subjectId: 'ana', ask: () => null });
    expect(r).toMatchObject({ ok: false, ran: false, verification: 'DECLINED', text: expect.stringContaining('they chose not to') });
  });
});

describe('runAutessaTool', () => {
  const session: MockResponse = { json: { sessionId: 'aafs1.k.r.1.s', expiresAt: '2099-01-01T00:00:00Z' } };
  const setUpTools = (responses: MockResponse[]) => {
    const mock = mockFetch([session, ...responses]);
    return { mock, firewall: new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: async () => {} }), { firewallId: 'fw_test' }) };
  };
  const stopped = (more: object, error = 'Not done.') => ({ json: { output: { error }, isError: true, stopped: more } });
  const asks = { action: 'VERIFY_FIRST', phase: 'TOOL_CALL', challenge: { challengeId: 'ch_1', prompt: 'The word?', methods: ['WORD_OF_THE_DAY'] } };

  it('sends which agent, conversation and person it is for', async () => {
    const { mock, firewall } = setUpTools([{ json: { output: { messageId: 'm1' }, isError: false } }]);
    const r = await firewall.runAutessaTool(CONVERSATION, 'send_email', { to: 'a@example.com' }, { subjectId: 'ana' });
    expect(r).toEqual({ ok: true, result: { messageId: 'm1' }, args: { to: 'a@example.com' }, ran: true, waits: false });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/agent-tools/send_email/invoke');
    expect(mock.calls[1]!.body).toEqual({ input: { to: 'a@example.com' }, sessionId: 'aafs1.k.r.1.s', firewallId: 'fw_test', subjectId: 'ana' });
  });

  it('asks the person and sends the same call again', async () => {
    const { mock, firewall } = setUpTools([stopped(asks), { json: { status: 'PASSED' } }, { json: { output: 1, isError: false, changed: { input: { note: '[REDACTED]' } } } }]);
    const r = await firewall.runAutessaTool(CONVERSATION, 'note', { note: 'key' }, { subjectId: 'ana', ask: () => 'lantern' });
    expect(r).toMatchObject({ ok: true, result: 1, verification: 'PASSED', args: { note: '[REDACTED]' } });
    expect(mock.calls[3]!.body).toEqual(mock.calls[1]!.body);
  });

  it('a stopped call is never a result, whatever the action is called', async () => {
    const held = { action: 'VERIFY_FIRST', phase: 'TOOL_RESULT', challenge: asks.challenge };
    const { firewall } = setUpTools([
      stopped(asks, 'Ask them to verify.'), stopped(held, 'It waits.'), stopped({ ...held, cantVerify: { code: 'NO_METHOD', message: '' }, challenge: undefined }),
      stopped({ action: 'HM', phase: 'TOOL_CALL' }), { json: { output: { rows: [1] }, isError: false, stopped: { action: 'BLOCK', phase: 'TOOL_RESULT' } } },
    ]);
    const run = () => firewall.runAutessaTool(CONVERSATION, 'list', {});
    expect(await run()).toMatchObject({ ok: false, ran: false, waits: false, text: 'Ask them to verify.' });
    expect(await run()).toMatchObject({ ok: false, ran: true, waits: true, text: 'It waits.' });
    expect(await run()).toMatchObject({ ok: false, waits: false, cantVerify: { code: 'NO_METHOD' } });
    expect(await run()).toMatchObject({ ok: false, ran: false });
    const last = await run();
    expect(last).toMatchObject({ ok: false, text: 'Result removed by policy.' });
    expect(last).not.toHaveProperty('result');
  });

  it('says how far the tool got when the person could not be asked', async () => {
    const ask = (): never => {
      throw new Error('the chat is gone');
    };
    const before = await setUpTools([stopped(asks)]).firewall.runAutessaTool(CONVERSATION, 'send_email', {}, { ask });
    expect(before).toMatchObject({ ok: false, ran: false, waits: false, text: UNCHECKED_CALL, error: { code: 'STEP_STILL_HELD' } });
    const after = await setUpTools([stopped({ ...asks, phase: 'TOOL_RESULT' })]).firewall.runAutessaTool(CONVERSATION, 'list', {}, { ask });
    expect(after).toMatchObject({ ok: false, ran: true, waits: true, text: UNCHECKED_RESULT, error: { code: 'STEP_STILL_HELD' } });
    const again = await setUpTools([stopped(asks), { json: { status: 'PASSED' } }, { status: 503 }]).firewall.runAutessaTool(CONVERSATION, 'send_email', {}, { ask: () => 'lantern' });
    expect(again).toMatchObject({ ok: false, ran: true, text: expect.stringContaining("isn't known whether this was done") });
  });

  it('is never run a second time after no answer, and the model reads that nobody knows', async () => {
    const { mock, firewall } = setUpTools([{ status: 503 }]);
    const r = await firewall.runAutessaTool(CONVERSATION, 'send_email', {});
    expect(r).toMatchObject({ ok: false, ran: true, text: expect.stringContaining("isn't known whether this was done"), error: { status: 503 } });
    expect(mock.calls).toHaveLength(2);
    const refused = await setUpTools([{ status: 404, json: { errors: ['No agent tool named "x".'] } }]).firewall.runAutessaTool(CONVERSATION, 'x', {});
    expect(refused).toMatchObject({ ok: false, ran: false });
    expect((await setUpTools([{ json: {} }]).firewall.runAutessaTool(CONVERSATION, 'x', {})).error).toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('the model reads what was wrong with the arguments', async () => {
    const run = (r: MockResponse) => setUpTools([r]).firewall.runAutessaTool(CONVERSATION, 'autessadb_search', { query: 'x' });
    expect(await run({ status: 400, json: { errors: ['table is required.'] } })).toMatchObject({
      ok: false, ran: false, text: 'Not done: table is required. Correct the arguments and make the call again.', error: { status: 400 },
    });
    expect((await run({ status: 400, json: { errorCode: 'SESSION_INVALID', errors: ['x'] } })).text).toBe(UNCHECKED_CALL);
    expect((await run({ status: 403, json: { errors: ['No'] } })).text).toBe(UNCHECKED_CALL);
  });
});
