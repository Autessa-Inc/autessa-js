import { describe, expect, it } from 'vitest';
import { AutessaClient, PermissionError, VERSION, ToolError } from '@autessa/core';
import { Messaging } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Messaging(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

describe('Messaging', () => {
  it('sendSms invokes the send_sms agent tool', async () => {
    const mock = mockFetch([{ json: { output: { messageId: 'sms_1', status: 'queued' }, isError: false } }]);
    const out = await make(mock).sendSms({ to: '+15555550123', body: 'Your order shipped.' }, { sessionId: 'conv-1' });
    expect(out).toEqual({ messageId: 'sms_1', status: 'queued' });
    expect(mock.calls[0]!.url.pathname).toBe('/clients/agent-tools/send_sms/invoke');
    expect(mock.calls[0]!.body).toEqual({ input: { to: '+15555550123', body: 'Your order shipped.' }, sessionId: 'conv-1' });
    expect(mock.calls[0]!.headers['user-agent']).toBe(`autessa-js/${VERSION} (messaging)`);
  });

  it('sendEmail invokes the send_email agent tool', async () => {
    const mock = mockFetch([{ json: { output: { messageId: 'em_1' }, isError: false } }]);
    await make(mock).sendEmail({ to: 'ana@example.com', subject: 'Receipt', body: '<p>Thanks</p>', html: true });
    expect(mock.calls[0]!.url.pathname).toBe('/clients/agent-tools/send_email/invoke');
    expect(mock.calls[0]!.body).toEqual({ input: { to: 'ana@example.com', subject: 'Receipt', body: '<p>Thanks</p>', html: true } });
  });

  it('raises ToolError when the tool reports an error, PermissionError on 403', async () => {
    const m1 = mockFetch([{ json: { output: { message: 'No SMS number configured' }, isError: true } }]);
    const err: any = await make(m1).sendSms({ to: '+15555550123', body: 'x' }).catch((e: any) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(err.message).toBe('No SMS number configured');
    const m2 = mockFetch([{ status: 403, json: { errors: ['Key may not run send_email'] } }]);
    await expect(make(m2).sendEmail({ to: 'a@example.com', subject: 's', body: 'b' })).rejects.toBeInstanceOf(PermissionError);
  });
});
