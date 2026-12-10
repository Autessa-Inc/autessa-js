import { describe, expect, it } from 'vitest';
import { AutessaClient } from '@autessa/core';
import { Firewall, stops, withheldToolNames, type InspectResponse } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

/*
 * T0 baseline (AAF fix plan). Records today's behaviour, including known defects. A PR that changes a row lists it
 * and names the plan item that meant to change it.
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
  { phase: 'USER_INPUT', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'USER_INPUT', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'DURESS',           enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'review: stops() is false for DURESS' },
  { phase: 'USER_INPUT', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'USER_INPUT', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  // TOOL_CALL (checkToolCall)
  { phase: 'TOOL_CALL', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_CALL', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'DURESS',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'duress stops the tool' },
  { phase: 'TOOL_CALL', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_CALL', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  // TOOL_RESULT (checkToolResult)
  { phase: 'TOOL_RESULT', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'TOOL_RESULT', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'DURESS',           enforced: true,  stops: true,  outcome: 'STOPS:stops()', note: 'duress withholds a sensitive tool result' },
  { phase: 'TOOL_RESULT', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_RESULT', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  // FINAL_RESPONSE (checkOutput)
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'FINAL_RESPONSE', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'DURESS',           enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'review: stops() is false for DURESS' },
  { phase: 'FINAL_RESPONSE', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'FINAL_RESPONSE', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  { phase: 'FINAL_RESPONSE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS', extra: { redactedText: 'Card ending [masked]' },
    note: 'review: redactedText is passed back on the verdict, but no helper applies it' },
  // TOOL_DEFINITIONS (checkToolDefinitions + withheldToolNames). No findings and no withheldTools unless `extra` says so.
  { phase: 'TOOL_DEFINITIONS', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes,get_weather)', note: 'no tool named: every tool is withheld' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'DURESS',           enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'review: stops() is false for DURESS' },
  { phase: 'TOOL_DEFINITIONS', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'TOOL_DEFINITIONS', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  { phase: 'TOOL_DEFINITIONS', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:tool-removed(read_notes)', extra: { withheldTools: ['notes/read_notes'] },
    note: 'withholds one tool: only that tool is withheld' },
  // VOICE (checkVoice)
  { phase: 'VOICE', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'ALLOW',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'FLAG',             enforced: true,  stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'FLAG',             enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'CHALLENGE',        enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'VOICE', action: 'CHALLENGE',        enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'REQUIRE_APPROVAL', enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'VOICE', action: 'REQUIRE_APPROVAL', enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'BLOCK',            enforced: true,  stops: true,  outcome: 'STOPS:stops()' },
  { phase: 'VOICE', action: 'BLOCK',            enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'DURESS',           enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'review: stops() is false for DURESS' },
  { phase: 'VOICE', action: 'DURESS',           enforced: false, stops: false, outcome: 'PROCEEDS' },
  { phase: 'VOICE', action: 'SOMETHING_NEW',    enforced: true,  stops: false, outcome: 'PROCEEDS', note: 'unknown action: treated as allow' },
  // billingStop is not in InspectResponse's type; a server that sends one gets it ignored.
  { phase: 'USER_INPUT', action: 'ALLOW',            enforced: true,  stops: false, outcome: 'PROCEEDS',
    extra: { billingStop: { reason: 'OUT_OF_CREDIT', message: 'Out of credit', action: 'TOP_UP' } }, note: 'review: billingStop is read by no SDK' },
];

const TOOLS = [
  { name: 'read_notes', description: 'Reads notes', inputSchema: { type: 'object' }, server: 'notes' },
  { name: 'get_weather', description: 'Weather by city', inputSchema: { type: 'object' }, server: 'notes' },
];

/** Sends the row's phase through the matching check* call. */
function send(fw: Firewall, phase: Phase): Promise<InspectResponse> {
  switch (phase) {
    case 'USER_INPUT':
      return fw.checkInput('t0', 'hello');
    case 'TOOL_CALL':
      return fw.checkToolCall('t0', 'issue_refund', { amount: 10 });
    case 'TOOL_RESULT':
      return fw.checkToolResult('t0', 'issue_refund', { ok: true });
    case 'FINAL_RESPONSE':
      return fw.checkOutput('t0', 'Card ending 4242');
    case 'TOOL_DEFINITIONS':
      return fw.checkToolDefinitions('t0', TOOLS);
    case 'VOICE':
      return fw.checkVoice('t0', new Uint8Array([1, 2, 3]));
  }
}

describe('T0 baseline: @autessa/firewall decision x phase', () => {
  it.each(TABLE.map((r) => [`${r.phase} ${r.action} enforced=${r.enforced}${r.extra ? ` +${Object.keys(r.extra).join('+')}` : ''}`, r] as const))(
    '%s',
    async (_name, row) => {
      const mock = mockFetch([{ json: { action: row.action, enforced: row.enforced, reasons: ['T0'], ...(row.extra ?? {}) } }]);
      const fw = new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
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
