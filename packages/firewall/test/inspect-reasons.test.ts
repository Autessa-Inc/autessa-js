import { describe, expect, it } from 'vitest';
import { AutessaClient } from '@autessa/core';
import { Firewall, stops } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

/** The approval ID on a held call, and the TOOL_WITHHELD and APPROVAL_REJECTED reasons, pass through to the caller. */

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Firewall(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }), { firewallId: 'fw_test' });

describe('inspect reasons and approval ID', () => {
  it('REQUIRE_APPROVAL: eventId (the approval ID) passes through unchanged on each check (keeping it stable on retry is up to the server)', async () => {
    const held = { action: 'WAIT_FOR_APPROVAL', enforced: true, reasons: ['EXFIL_HOST'], eventId: 'evt_approval_1' };
    const mock = mockFetch([{ json: held }, { json: held }]);
    const fw = make(mock);
    const first = await fw.checkToolCall('aafs1.test.signed.1.sig', 'send_email', { to: 'a@example.test' });
    const retry = await fw.checkToolCall('aafs1.test.signed.1.sig', 'send_email', { to: 'a@example.test' });
    expect(first.eventId).toBe('evt_approval_1');
    expect(retry.eventId).toBe(first.eventId);
    expect(stops(first)).toBe(true);
  });

  it('TOOL_WITHHELD and APPROVAL_REJECTED pass through as BLOCK reasons, and stops() is true for them', async () => {
    const mock = mockFetch([
      { json: { action: 'BLOCK', enforced: true, reasons: ['TOOL_WITHHELD'], findings: [{ code: 'TOOL_WITHHELD', action: 'BLOCK' }] } },
      { json: { action: 'BLOCK', enforced: true, reasons: ['APPROVAL_REJECTED'], eventId: 'evt_approval_1' } },
    ]);
    const fw = make(mock);
    const withheld = await fw.checkToolCall('aafs1.test.signed.1.sig', 'export_notes', {});
    expect(withheld.reasons).toEqual(['TOOL_WITHHELD']);
    expect(stops(withheld)).toBe(true);
    const rejected = await fw.checkToolCall('aafs1.test.signed.1.sig', 'send_email', { to: 'a@example.test' });
    expect(rejected.reasons).toEqual(['APPROVAL_REJECTED']);
    expect(stops(rejected)).toBe(true);
  });

  it('a reason this version does not know passes through, and the action still decides', async () => {
    const reasons = ['SENSITIVE_DATA_OUT', 'A_REASON_ADDED_LATER'];
    const findings = reasons.map((code) => ({ code }));
    const fw = make(mockFetch([
      { json: { action: 'MONITOR', enforced: true, reasons, findings } },
      { json: { action: 'BLOCK', enforced: true, reasons, findings } },
    ]));
    const flagged = await fw.checkToolCall('aafs1.test.signed.1.sig', 'post_message', {});
    expect(flagged.reasons).toEqual(reasons);
    expect(stops(flagged)).toBe(false);
    const blocked = await fw.checkToolCall('aafs1.test.signed.1.sig', 'post_message', {});
    expect(blocked.reasons).toEqual(reasons);
    expect(stops(blocked)).toBe(true);
  });
});
