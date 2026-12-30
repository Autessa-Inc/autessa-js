import { describe, expect, it } from 'vitest';
import { AutessaClient } from '@autessa/core';
import { Firewall, stops, withheldToolNames, type InspectResponse } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

/*
 * What the helpers say about every action at every phase, for a verdict without `instructions`.
 *
 * The core SDK has no agent loop: the helpers are the integration. Each row sends one check through the real
 * `check*` call (inspect mocked), then records what the helpers say about the verdict:
 *   - every phase but TOOL_DEFINITIONS: `stops(verdict)`. `STOPS:stops()` when it is true, `PROCEEDS` when false.
 *   - TOOL_DEFINITIONS: `withheldToolNames(verdict, TOOLS)`. `STOPS:tool-removed(<names>)` when it names a tool,
 *     `PROCEEDS` when it names none. The `stops` column records `stops(verdict)` for the same verdict.
 * The verdict for a row is `{ action, enforced, reasons: ['T0'] }` plus the row's `extra` fields.
 */
type Phase = 'USER_INPUT' | 'TOOL_CALL' | 'TOOL_RESULT' | 'FINAL_RESPONSE' | 'TOOL_DEFINITIONS' | 'VOICE';
type Outcome = 'PROCEEDS' | `STOPS:${string}` | `RAISES:${string}` | 'NOT_INSPECTED';
interface Row {
  phase: Phase;
  action: string;
  enforced: boolean;
  outcome: Outcome;
  /** stops(verdict), recorded for every row. */
  stops: boolean;
  extra?: Record<string, unknown>;
  note?: string;
}

// prettier-ignore
const TABLE: Row[] = [
  // USER_INPUT (checkInput)
  { phase: 'USER_INPUT', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'VERIFY_FIRST',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'REDACT',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'nothing says what it was changed to' },
  { phase: 'USER_INPUT', action: 'SOMETHING_NEW',    enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'unknown action: stops, as a BLOCK' },
  // TOOL_CALL (checkToolCall)
  { phase: 'TOOL_CALL', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'VERIFY_FIRST',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'REDACT',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'nothing says what it was changed to' },
  { phase: 'TOOL_CALL', action: 'SOMETHING_NEW',    enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'unknown action: stops, as a BLOCK' },
  // TOOL_RESULT (checkToolResult)
  { phase: 'TOOL_RESULT', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'VERIFY_FIRST',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'REDACT',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'nothing says what it was changed to' },
  { phase: 'TOOL_RESULT', action: 'SOMETHING_NEW',    enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'unknown action: stops, as a BLOCK' },
  // FINAL_RESPONSE (checkOutput)
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'VERIFY_FIRST',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'REDACT',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'nothing says what it was changed to' },
  { phase: 'FINAL_RESPONSE', action: 'SOMETHING_NEW',    enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'unknown action: stops, as a BLOCK' },
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS', extra: { redactedText: 'Card ending [masked]' },
    note: 'redactedText is passed back on the verdict, but no helper applies it' },
  // TOOL_DEFINITIONS (checkToolDefinitions + withheldToolNames). No findings and no withheldTools unless `extra` says so.
  { phase: 'TOOL_DEFINITIONS', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'VERIFY_FIRST',        enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'REDACT',           enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'nothing says what it was changed to' },
  { phase: 'TOOL_DEFINITIONS', action: 'SOMETHING_NEW',    enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'unknown action: stops, as a BLOCK' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes)', extra: { withheldTools: ['notes/read_notes'] },
    note: 'withholds one tool: only that tool is withheld' },
  // VOICE (checkVoice)
  { phase: 'VOICE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'MONITOR',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'MONITOR',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'VERIFY_FIRST',        enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'the call goes on; the server applies it at the next protected tool' },
  { phase: 'VOICE', action: 'VERIFY_FIRST',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'WAIT_FOR_APPROVAL', enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'the call goes on; the server applies it at the next protected tool' },
  { phase: 'VOICE', action: 'WAIT_FOR_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'BLOCK',            enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'the call goes on; the server applies it at the next protected tool' },
  { phase: 'VOICE', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'REDACT',           enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'nothing says what it was changed to' },
  { phase: 'VOICE', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'the call goes on; the server applies it at the next protected tool' },
  // billingStop is not in InspectResponse's type; a server that sends one gets it ignored.
  { phase: 'USER_INPUT', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS',
    extra: { billingStop: { reason: 'OUT_OF_CREDIT', message: 'Out of credit', action: 'TOP_UP' } }, note: 'billingStop is read by no SDK' },
];

const TOOLS = [
  { name: 'read_notes', description: 'Reads notes', inputSchema: { type: 'object' }, server: 'notes' },
  { name: 'get_weather', description: 'Weather by city', inputSchema: { type: 'object' }, server: 'notes' },
];

/** Sends the row's phase through the matching check* call. */
function send(fw: Firewall, phase: Phase): Promise<InspectResponse> {
  switch (phase) {
    case 'USER_INPUT':
      return fw.checkInput('aafs1.test.signed.1.sig', 'hello');
    case 'TOOL_CALL':
      return fw.checkToolCall('aafs1.test.signed.1.sig', 'issue_refund', { amount: 10 });
    case 'TOOL_RESULT':
      return fw.checkToolResult('aafs1.test.signed.1.sig', 'issue_refund', { ok: true });
    case 'FINAL_RESPONSE':
      return fw.checkOutput('aafs1.test.signed.1.sig', 'Card ending 4242');
    case 'TOOL_DEFINITIONS':
      return fw.checkToolDefinitions('aafs1.test.signed.1.sig', TOOLS);
    case 'VOICE':
      return fw.checkVoice('aafs1.test.signed.1.sig', new Uint8Array([1, 2, 3]));
  }
}

describe('@autessa/firewall: every action at every phase', () => {
  it.each(TABLE.map((r) => [`${r.phase} ${r.action} enforced=${r.enforced}${r.extra ? ` +${Object.keys(r.extra).join('+')}` : ''}`, r] as const))(
    '%s',
    async (_name, row) => {
      const mock = mockFetch([{ json: { action: row.action, enforced: row.enforced, reasons: ['T0'], ...(row.extra ?? {}) } }]);
      const fw = new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }), { firewallId: 'fw_test' });
      const verdict = await send(fw, row.phase);

      expect(mock.calls).toHaveLength(1);
      expect(mock.calls[0]!.url.pathname).toBe('/clients/aaf/inspect');
      expect((mock.calls[0]!.body as { phase: string }).phase).toBe(row.phase);

      let outcome: Outcome;
      if (row.phase === 'TOOL_DEFINITIONS') {
        const withheld = [...withheldToolNames(verdict, TOOLS)];
        outcome = withheld.length ? `STOPS:tool-removed(${withheld.join(',')})` : 'PROCEEDS';
      } else {
        outcome = stops(verdict) ? 'STOPS:stops()' : 'PROCEEDS';
      }
      expect({ outcome, stops: stops(verdict) }).toEqual({ outcome: row.outcome, stops: row.stops });
      // The verdict comes back as the server sent it: nothing is dropped or rewritten.
      if (row.extra) expect(verdict).toMatchObject(row.extra);
    },
  );
});
