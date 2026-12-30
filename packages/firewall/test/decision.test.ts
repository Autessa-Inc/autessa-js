import { describe, expect, it } from 'vitest';
import { AuthError, AutessaError, ConnectionError, PermissionError, RateLimitError, ServerError, TimeoutError } from '@autessa/core';
import { decide, failModeApplies, stops } from '../src/index';

const init = (status: number, code = 'x') => ({ status, code, message: 'm' });
const hold = (kind: string, extra: object = {}) => ({
  type: 'hold',
  kind,
  id: 'h_1',
  otherwise: [{ type: 'synthetic_tool_result', text: "This can't be done." }],
  ...extra,
});

describe('decide follows the instructions', () => {
  it('a blocked message: tombstone, safe reply, end of turn', () => {
    const instructions = [
      { type: 'tombstone', text: '[gone]' },
      { type: 'replace', text: 'No.' },
      { type: 'stop_turn' },
    ];
    expect(decide({ action: 'BLOCK', enforced: true, instructions }, { phase: 'USER_INPUT' })).toEqual({
      proceed: false,
      stopTurn: true,
      tombstone: '[gone]',
      reply: 'No.',
      withheldTools: [],
    });
  });

  it('instructions win over the action', () => {
    expect(decide({ action: 'BLOCK', enforced: true, instructions: [{ type: 'pass' }] }, { phase: 'VOICE' }).proceed).toBe(true);
    expect(decide({ action: 'ALLOW', enforced: true, instructions: [{ type: 'stop_turn' }] }).proceed).toBe(false);
  });

  it('a hold waits only for what the caller can wait for; otherwise its fallback replaces the whole list', () => {
    const approval = {
      action: 'WAIT_FOR_APPROVAL',
      enforced: true,
      instructions: [hold('APPROVE'), { type: 'synthetic_tool_result', text: 'Waiting.' }],
    };
    expect(decide(approval, { phase: 'TOOL_CALL', canApprove: true })).toMatchObject({
      proceed: false,
      hold: { kind: 'APPROVE', id: 'h_1' },
      toolResult: 'Waiting.',
    });
    for (const options of [{}, { canVerify: true }]) {
      const d = decide(approval, { phase: 'TOOL_CALL', ...options });
      expect(d.hold).toBeUndefined();
      expect(d.toolResult).toBe("This can't be done.");
    }
    const verify = { action: 'VERIFY_FIRST', enforced: true, instructions: [hold('VERIFY')] };
    expect(decide(verify, { phase: 'TOOL_CALL', canVerify: true }).hold).toEqual({ kind: 'VERIFY', id: 'h_1' });
    expect(decide(verify, { phase: 'TOOL_CALL', canApprove: true }).hold).toBeUndefined();
  });

  it.each([
    ['an unknown type', [{ type: 'pass' }, { type: 'teleport' }]],
    ['an unknown type inside otherwise', [hold('VERIFY', { otherwise: [{ type: 'teleport' }] })]],
    ['an empty list', []],
    ['not a list', 'pass'],
    ['not an object', [null]],
    ['a hold of an unknown kind with no fallback', [hold('WAIT_FOR_MOON', { otherwise: undefined })]],
    ['a fallback that would pass', [hold('WAIT_FOR_MOON', { otherwise: [{ type: 'pass' }] })]],
    ['a fallback that holds again', [hold('WAIT_FOR_MOON', { otherwise: [hold('VERIFY')] })]],
  ])('%s is a BLOCK', (_name, instructions) => {
    const d = decide({ action: 'ALLOW', enforced: true, instructions: instructions as never }, { phase: 'TOOL_CALL', canVerify: true, canApprove: true });
    expect(d).toEqual({ proceed: false, stopTurn: false, toolResult: "This can't be done.", withheldTools: [] });
  });

  it('withheld tools are left out and the turn goes on; told to withhold but not which, none is used', () => {
    const of = (tools?: string[]) => ({ action: 'BLOCK', enforced: true, instructions: [{ type: 'withhold_tools', tools }] });
    expect(decide(of(['a/b']), { phase: 'TOOL_DEFINITIONS' })).toMatchObject({ proceed: true, withheldTools: ['a/b'] });
    expect(stops(of(['a/b']), 'TOOL_DEFINITIONS')).toBe(true);
    expect(decide(of([]), { phase: 'TOOL_DEFINITIONS' }).proceed).toBe(false);
  });

  it('without instructions, the action table decides', () => {
    expect(decide({ action: 'BLOCK', enforced: true, safeReply: 'Policy reply.' }, { phase: 'USER_INPUT' })).toMatchObject({
      reply: 'Policy reply.',
      tombstone: '[message removed by policy]',
      stopTurn: true,
    });
    expect(decide({ action: 'VERIFY_FIRST', challenge: { challengeId: 'ch' } }, { phase: 'TOOL_CALL', canVerify: true }).hold).toEqual({ kind: 'VERIFY', id: 'ch' });
    expect(decide({ action: 'VERIFY_FIRST' }, { phase: 'TOOL_RESULT', canVerify: true })).toMatchObject({ toolResult: 'Result removed by policy.' });
    expect(decide({ action: 'WAIT_FOR_APPROVAL', eventId: 'ap' }, { phase: 'TOOL_CALL', canApprove: true }).hold).toEqual({ kind: 'APPROVE', id: 'ap' });
    expect(decide({ action: 'toString' }, { phase: 'TOOL_CALL' }).proceed).toBe(false);
    expect(decide({ action: 'ALLOW' }, { phase: 'constructor' }).proceed).toBe(true);
    expect(decide({ action: 'MONITOR', withheldTools: ['a'] }, { phase: 'TOOL_DEFINITIONS' }).withheldTools).toEqual(['a']);
    expect(decide({ action: 'BLOCK', enforced: false }, { phase: 'TOOL_CALL' }).proceed).toBe(true);
  });
});

describe('failModeApplies', () => {
  it.each([
    ['unreachable', new ConnectionError(init(0, 'connection_error')), true],
    ['a 500', new ServerError(init(500, 'server_error')), true],
    ['too many requests', new RateLimitError(init(429, 'rate_limited')), false],
    ['too many new conversations', new RateLimitError(init(429, 'SESSION_RATE_LIMITED')), false],
    ['a 408', new AutessaError(init(408, 'http_408')), false],
    ['the session check could not run', new ServerError(init(503, 'SESSION_CHECK_UNAVAILABLE')), false],
    ['a refused session', new PermissionError(init(403, 'SESSION_INVALID')), false],
    ['not a verdict', new AutessaError(init(200, 'BAD_RESPONSE')), false],
    ['not JSON', new AutessaError(init(200, 'invalid_response')), false],
    ['a bad key', new AuthError(init(401)), false],
    ['no answer in time', new TimeoutError(init(0, 'timeout')), true],
    ['a bad signing key', new AutessaError(init(0, 'invalid_signing_key')), false],
    ['a request that could not be signed', new AutessaError(init(0, 'signing_failed')), false],
    ['nothing to send a request with', new AutessaError(init(0, 'no_fetch')), false],
    ['a bug in the app', new TypeError('x'), false],
    ['not an error', 'x', false],
  ])('%s', (_name, err, applies) => expect(failModeApplies(err)).toBe(applies));

  it('the caller gave up waiting', () => {
    expect(failModeApplies(new DOMException('x', 'TimeoutError'))).toBe(true);
  });
});
