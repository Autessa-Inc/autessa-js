import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutessaClient, ValidationError } from '@autessa/core';
import { Firewall } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

/** Warnings on the inspect verdict, and an unknown request field is refused. */

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }), { firewallId: 'fw_test' });

const NO_SUBJECT =
  'Unusual-request checks are on, but no subjectId was sent, so each session counts as a new person and nothing is compared. Send your own id for the end user as subjectId.';

afterEach(() => vi.restoreAllMocks());

describe('inspect warnings', () => {
  it('a response with warnings parses and keeps them', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mock = mockFetch([{ json: { action: 'ALLOW', enforced: true, warnings: [NO_SUBJECT] } }]);
    const v = await make(mock).checkInput('aafs1.test.signed.1.sig', 'hello');
    expect(v.action).toBe('ALLOW');
    expect(v.warnings).toEqual([NO_SUBJECT]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain(NO_SUBJECT);
  });

  it('a response without warnings parses, with warnings undefined, and logs nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mock = mockFetch([{ json: { action: 'MONITOR', enforced: true, reasons: ['PROMPT_INJECTION'] } }, { json: { action: 'ALLOW', warnings: null } }]);
    const fw = make(mock);
    const v = await fw.checkInput('aafs1.test.signed.1.sig', 'hello');
    expect(v.action).toBe('MONITOR');
    expect(v.warnings).toBeUndefined();
    expect((await fw.checkInput('aafs1.test.signed.1.sig', 'hi')).warnings).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('each distinct warning is logged once per process, however many checks carry it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = 'Warning A for the once-per-process test.';
    const b = 'Warning B for the once-per-process test.';
    const mock = mockFetch([{ json: { action: 'ALLOW', warnings: [a] } }, { json: { action: 'ALLOW', warnings: [a, b] } }, { json: { action: 'ALLOW', warnings: [b] } }]);
    const fw = make(mock);
    await fw.checkInput('aafs1.test.signed.1.sig', 'one');
    await make(mockFetch([{ json: { action: 'ALLOW', warnings: [a] } }])).checkInput('aafs1.test.signed.1.sig', 'other client');
    await fw.checkToolCall('aafs1.test.signed.1.sig', 'lookup', {});
    await fw.checkOutput('aafs1.test.signed.1.sig', 'reply');
    expect(warn.mock.calls.map((c) => c[0])).toEqual([`[autessa/firewall] inspect warning: ${a}`, `[autessa/firewall] inspect warning: ${b}`]);
  });

  it('a throwing console does not fail the check', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {
      throw new Error('console is broken');
    });
    const mock = mockFetch([{ json: { action: 'ALLOW', warnings: ['A warning for the broken-console test.'] } }]);
    expect((await make(mock).checkInput('aafs1.test.signed.1.sig', 'x')).action).toBe('ALLOW');
  });

  it('an unknown request field is a ValidationError that keeps the server message', async () => {
    const message = 'Unknown field `toolArgs`. Did you mean `args`?';
    const mock = mockFetch([{ status: 400, json: { errors: [message] } }]);
    const err = await make(mock)
      .inspect({ sessionId: 'aafs1.test.signed.1.sig', phase: 'TOOL_CALL', toolName: 'refund', toolArgs: { amount: 1 } } as never)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).status).toBe(400);
    expect((err as ValidationError).message).toContain(message);
    expect(mock.calls).toHaveLength(1);
  });
});
