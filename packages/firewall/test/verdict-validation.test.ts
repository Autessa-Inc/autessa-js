import { describe, expect, it } from 'vitest';
import { AutessaClient, AutessaError } from '@autessa/core';
import { Firewall, stops, withheldToolNames } from '../src/index';
import type { InspectResponse } from '../src/index';
import { mockFetch, noSleep, TEST_KEY, type MockResponse } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }), { firewallId: 'fw_test' });

async function badResponse(response: MockResponse) {
  const err = await make(mockFetch([response])).checkInput('aafs1.test.signed.1.sig', 'hello').then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AutessaError);
  expect((err as AutessaError).code).toBe('BAD_RESPONSE');
  return err as AutessaError;
}

describe('inspect refuses an answer that is not a verdict', () => {
  it('an empty body throws BAD_RESPONSE', async () => {
    await badResponse({ status: 200, text: '' });
  });

  it('an empty JSON object throws BAD_RESPONSE', async () => {
    await badResponse({ json: {} });
  });

  it('a 204 with no body throws BAD_RESPONSE', async () => {
    await badResponse({ status: 204 });
  });

  it('a JSON body that is not an object throws BAD_RESPONSE', async () => {
    await badResponse({ json: null });
    await badResponse({ json: ['ALLOW'] });
    await badResponse({ json: 'ALLOW' });
  });

  it('a body without an action throws BAD_RESPONSE', async () => {
    await badResponse({ json: { enforced: true, reasons: [] } });
  });

  it('an action that is not a string throws BAD_RESPONSE', async () => {
    await badResponse({ json: { action: 7, enforced: true } });
    await badResponse({ json: { action: { name: 'ALLOW' } } });
  });

  it('a 200 body with errors throws BAD_RESPONSE, even with an action', async () => {
    await badResponse({ json: { action: 'ALLOW', errors: [{ message: 'upstream failed' }] } });
    await badResponse({ json: { errors: ['nope'] } });
    await badResponse({ json: { action: 'ALLOW', errors: 'upstream failed' } });
    await badResponse({ json: { action: 'ALLOW', errors: { message: 'upstream failed' } } });
  });

  it('the message names the base URL and leaves out the key and the body', async () => {
    const err = await badResponse({ json: { secretField: 'do-not-leak', errors: ['x'] } });
    expect(err.message).toContain('AUTESSA_BASE_URL');
    expect(err.message).not.toContain(TEST_KEY);
    expect(err.message).not.toContain('do-not-leak');
  });

  it('an empty errors list does not get in the way of a real verdict', async () => {
    const v = await make(mockFetch([{ json: { action: 'ALLOW', enforced: true, errors: [] } }])).checkInput('aafs1.test.signed.1.sig', 'hello');
    expect(v.action).toBe('ALLOW');
  });
});

describe('stops() with an action it does not know', () => {
  const phases = ['USER_INPUT', 'TOOL_CALL', 'TOOL_RESULT', 'FINAL_RESPONSE'] as const;

  it('stops at every phase when enforced', () => {
    for (const phase of phases) {
      expect(stops({ action: 'QUARANTINE' } as unknown as InspectResponse, phase)).toBe(true);
      expect(stops({ action: 'QUARANTINE', enforced: true } as unknown as InspectResponse, phase)).toBe(true);
    }
  });

  it('stops a verdict returned by inspect, at every phase', async () => {
    for (const phase of phases) {
      const mock = mockFetch([{ json: { action: 'QUARANTINE', enforced: true } }]);
      const v = await make(mock).inspect({ sessionId: 'aafs1.test.signed.1.sig', phase } as never);
      expect(stops(v)).toBe(true);
    }
  });

  it('stops also when it says that nothing is enforced: what the action means is not known', () => {
    for (const phase of phases) {
      expect(stops({ action: 'QUARANTINE', enforced: false } as unknown as InspectResponse, phase)).toBe(true);
    }
  });

  it('withholds every tool', () => {
    const tools = [{ name: 'a' }, { name: 'b' }];
    expect([...withheldToolNames({ action: 'QUARANTINE', enforced: true } as unknown as InspectResponse, tools)]).toEqual(['a', 'b']);
  });
});

describe('stops() with the actions it knows', () => {
  it('behaves as before', () => {
    expect(stops({ action: 'BLOCK' })).toBe(true);
    expect(stops({ action: 'VERIFY_FIRST' })).toBe(true);
    expect(stops({ action: 'WAIT_FOR_APPROVAL' })).toBe(true);
    expect(stops({ action: 'ALLOW' })).toBe(false);
    expect(stops({ action: 'MONITOR' })).toBe(false);
    expect(stops({ action: 'BLOCK', enforced: false })).toBe(false);
  });
});

describe('a verdict with no action', () => {
  it('stops, however the action is missing', () => {
    for (const v of [{}, { action: undefined }, { action: null }, { action: '' }, { enforced: true }, { enforced: false }]) {
      expect(stops(v as unknown as InspectResponse)).toBe(true);
    }
  });

  it('does not stop when there is no verdict at all', () => {
    expect(stops(null)).toBe(false);
    expect(stops(undefined)).toBe(false);
  });

  it('withholds every tool', () => {
    const tools = [{ name: 'a' }, { name: 'b' }];
    expect([...withheldToolNames({} as InspectResponse, tools)]).toEqual(['a', 'b']);
  });
});
