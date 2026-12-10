import { describe, expect, it } from 'vitest';
import { AutessaClient, TimeoutError, ToolError } from '@autessa/core';
import { Approvals } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Approvals(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
const fast = { intervalMs: 1, sleep: noSleep };

describe('Approvals', () => {
  it('request sends request_approval and returns the id', async () => {
    const mock = mockFetch([{ json: { output: { approvalId: 'apr_1' }, isError: false } }]);
    const r = await make(mock).request({ title: 'Refund $120 to order 1042?', details: 'Customer asked twice.', approvers: ['role:support-leads'], timeout: 900 });
    expect(r.approvalId).toBe('apr_1');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/agent-tools/request_approval/invoke');
    expect((mock.calls[0]!.body as any).input).toMatchObject({ title: 'Refund $120 to order 1042?', timeoutSec: 900 });
    expect((mock.calls[0]!.body as any).input).not.toHaveProperty('timeout');
  });

  it('request gives people an hour by default', async () => {
    const mock = mockFetch([{ json: { output: { approvalId: 'apr_1' }, isError: false } }]);
    await make(mock).request({ title: 't' });
    expect((mock.calls[0]!.body as any).input).toMatchObject({ timeoutSec: 3600 });
  });

  it('request fails clearly when no approvalId comes back', async () => {
    const mock = mockFetch([{ json: { output: {}, isError: false } }]);
    await expect(make(mock).request({ title: 't', timeout: 60 })).rejects.toThrow(/approvalId/);
  });

  it('get returns PENDING; wait polls until decided', async () => {
    const mock = mockFetch([
      { json: { output: { approvalId: 'apr_1', decision: 'PENDING' }, isError: false } },
      { json: { output: { approvalId: 'apr_1', decision: 'PENDING' }, isError: false } },
      { json: { output: { approvalId: 'apr_1', decision: 'APPROVED', by: 'lead@example.com', at: '2026-01-01T00:00:00Z' }, isError: false } },
    ]);
    const a = make(mock);
    expect((await a.get('apr_1')).decision).toBe('PENDING');
    expect(await a.wait('apr_1', fast)).toEqual({ decision: 'APPROVED', by: 'lead@example.com', at: '2026-01-01T00:00:00Z' });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/agent-tools/get_approval/invoke');
    expect((mock.calls[1]!.body as any).input).toEqual({ approvalId: 'apr_1' });
  });

  it('requestAndWait returns DENIED and EXPIRED decisions', async () => {
    const mock = mockFetch([
      { json: { output: { approvalId: 'apr_2' }, isError: false } },
      { json: { output: { approvalId: 'apr_2', decision: 'DENIED', by: 'lead@example.com' }, isError: false } },
      { json: { output: { approvalId: 'apr_3' }, isError: false } },
      { json: { output: { approvalId: 'apr_3', decision: 'EXPIRED' }, isError: false } },
    ]);
    const a = make(mock);
    expect(await a.requestAndWait({ title: 't', timeout: 60 }, fast)).toEqual({ approvalId: 'apr_2', decision: 'DENIED', by: 'lead@example.com' });
    expect(await a.requestAndWait({ title: 't', timeout: 60 }, fast)).toEqual({ approvalId: 'apr_3', decision: 'EXPIRED' });
  });

  it('wait times out, and tool errors surface', async () => {
    const pending = mockFetch(() => ({ json: { output: { approvalId: 'a', decision: 'PENDING' }, isError: false } }));
    await expect(make(pending).wait('a', { intervalMs: 10, timeoutMs: 5, sleep: noSleep })).rejects.toBeInstanceOf(TimeoutError);
    const bad = mockFetch([{ json: { output: 'Unknown approval', isError: true } }]);
    await expect(make(bad).get('zzz')).rejects.toBeInstanceOf(ToolError);
  });
});
