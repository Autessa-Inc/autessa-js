import { describe, expect, it } from 'vitest';
import { AutessaClient, BudgetError, TimeoutError, ValidationError } from '@autessa/core';
import { Synth, cellToValue, toEvalCases, toSeed } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) => new Synth(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
const fast = { intervalMs: 1, sleep: noSleep };
const job = (status: string, extra: Record<string, unknown> = {}) => ({ job: { jobId: 'job_1', status, ...extra } });

describe('Synth', () => {
  it('proposeSchema sends the description and examples', async () => {
    const mock = mockFetch([{ json: { schema: { columnDefinitions: [{ columnName: 'subject', columnType: 'SHORT_TEXT' }] }, suggestedTableName: 'tickets' } }]);
    const r = await make(mock).proposeSchema({ description: 'support tickets for a bike shop', examples: [{ subject: 'Flat tire' }] });
    expect(r.suggestedTableName).toBe('tickets');
    expect(r.schema.columnDefinitions?.[0]?.columnName).toBe('subject');
    expect(mock.calls[0]!.url.pathname).toBe('/clients/synthetic-data/schema/propose');
    expect(mock.calls[0]!.body).toEqual({ description: 'support tickets for a bike shop', sampleRowsJson: '[{"subject":"Flat tire"}]' });
  });

  it('generate returns plain rows', async () => {
    const mock = mockFetch([{ json: { rows: [{ subject: { columnType: 'SHORT_TEXT', textValue: 'Flat tire' }, priority: { integerValue: 2 } }, { subject: 'Bent rim', priority: 1 }], rowCount: 2, rejectedRowCount: 1 } }]);
    const r = await make(mock).generate({ description: 'tickets', columns: [{ columnName: 'subject', columnType: 'SHORT_TEXT' }], rowCount: 2 });
    expect(r).toEqual({ rows: [{ subject: 'Flat tire', priority: 2 }, { subject: 'Bent rim', priority: 1 }], rowCount: 2, rejectedRowCount: 1 });
    expect(mock.calls[0]!.body).toEqual({ description: 'tickets', columnDefinitions: [{ columnName: 'subject', columnType: 'SHORT_TEXT' }], rowCount: 2 });
  });

  it('generate with only a description proposes the columns first (the server needs columnDefinitions)', async () => {
    const cols = [{ columnName: 'subject', columnType: 'SHORT_TEXT' }];
    const mock = mockFetch([{ json: { schema: { columnDefinitions: cols } } }, { json: { rows: [{ subject: 'Flat tire' }], rowCount: 1 } }]);
    const r = await make(mock).generate({ description: 'support tickets', rowCount: 1, examples: [{ subject: 'Bent rim' }] });
    expect(r.rows).toEqual([{ subject: 'Flat tire' }]);
    expect(mock.calls.map((c) => c.url.pathname)).toEqual(['/clients/synthetic-data/schema/propose', '/clients/synthetic-data/generate']);
    expect(mock.calls[0]!.body).toEqual({ description: 'support tickets', sampleRowsJson: '[{"subject":"Bent rim"}]' });
    expect(mock.calls[1]!.body).toEqual({ description: 'support tickets', columnDefinitions: cols, rowCount: 1, sampleRowsJson: '[{"subject":"Bent rim"}]' });
  });

  it('generate says so plainly when no columns could be proposed', async () => {
    const mock = mockFetch([{ json: { schema: {} } }]);
    await expect(make(mock).generate({ description: '?' })).rejects.toThrow(/No columns could be proposed/);
    expect(mock.calls).toHaveLength(1);
  });

  it('a file job with only a description proposes the columns first', async () => {
    const cols = [{ columnName: 'subject', columnType: 'SHORT_TEXT' }];
    const mock = mockFetch([{ json: { schema: { columnDefinitions: cols } } }, { json: { jobId: 'job_9' } }]);
    expect(await make(mock).createJob({ name: 'tickets', description: 'support tickets', rowCount: 5, writeMode: 'REVIEW' })).toBe('job_9');
    expect(mock.calls.map((c) => c.url.pathname)).toEqual(['/clients/synthetic-data/schema/propose', '/clients/synthetic-data/jobs']);
    expect(mock.calls[1]!.body).toEqual({ name: 'tickets', description: 'support tickets', rowCount: 5, writeMode: 'REVIEW', columnDefinitions: cols });
  });

  it('createJob, then waitForJob stops at review; approve finishes it', async () => {
    const mock = mockFetch([
      { json: { jobId: 'job_1' } },
      { json: job('GENERATING') },
      { json: job('AWAITING_REVIEW', { batches: [{ batchId: 'b1', batchIndex: 0, hasStagedRows: true }] }) },
      { json: { batchId: 'b1', batchIndex: 0, rowCount: 1, columns: [], rows: [{ subject: { textValue: 'Flat tire' } }] } },
      { json: job('AWAITING_REVIEW') },
      { json: job('WRITING') },
      { json: job('WRITING') },
      { json: job('COMPLETED', { insertedRowCount: 20 }) },
    ]);
    const s = make(mock);
    const id = await s.createJob({ name: 'tickets', description: 'tickets', rowCount: 20, targetType: 'EXISTING_TABLE', tableId: 'tb_1', writeMode: 'REVIEW' });
    expect(id).toBe('job_1');
    expect(mock.calls[0]!.body).toMatchObject({ name: 'tickets', rowCount: 20, targetType: 'EXISTING_TABLE', tableId: 'tb_1', writeMode: 'REVIEW' });
    // A table job fills its table's columns: nothing is proposed.
    expect(mock.calls[0]!.url.pathname).toBe('/clients/synthetic-data/jobs');
    expect((await s.waitForJob(id, fast)).status).toBe('AWAITING_REVIEW');
    const p = await s.preview(id, { batchIndex: 0 });
    expect(p.rows).toEqual([{ subject: 'Flat tire' }]);
    expect(mock.calls[3]!.url.search).toBe('?batchIndex=0');
    await s.excludeRows(id, 'b1', [3, 4]);
    expect(mock.calls[4]!.body).toEqual({ jobId: 'job_1', batchId: 'b1', rowIndexes: [3, 4] });
    expect((await s.approve(id)).status).toBe('WRITING');
    const done = await s.waitForJob(id, fast);
    expect(done.insertedRowCount).toBe(20);
  });

  it('the job actions call their routes', async () => {
    const mock = mockFetch(() => ({ json: job('CANCELLED') }));
    const s = make(mock);
    await s.discard('job_1');
    await s.cancel('job_1');
    await s.append('job_1', 50);
    await s.regenerateBatch('job_1', 'b2');
    expect(mock.calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['discard', 'cancel', 'append', 'regenerate-batch']);
    expect(mock.calls[2]!.body).toEqual({ jobId: 'job_1', additionalRowCount: 50 });
    expect(mock.calls[3]!.body).toEqual({ jobId: 'job_1', batchId: 'b2' });
  });

  it('listJobs and export', async () => {
    const mock = mockFetch([{ json: { jobs: [{ jobId: 'a', status: 'COMPLETED' }] } }, { json: { downloadUrl: 'https://downloads.example.test/a.csv' } }]);
    const s = make(mock);
    expect(await s.listJobs()).toEqual([{ jobId: 'a', status: 'COMPLETED' }]);
    expect(await s.export('a', { format: 'CSV' })).toEqual({ downloadUrl: 'https://downloads.example.test/a.csv' });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/synthetic-data/jobs/a/export');
    expect(mock.calls[1]!.url.searchParams.get('format')).toBe('CSV');
  });

  it('errors: 400, a 200 with errors, a billing stop, and a wait that times out', async () => {
    await expect(make(mockFetch([{ status: 400, json: { errors: ['rowCount too large'] } }])).generate({ rowCount: 1e6 })).rejects.toBeInstanceOf(ValidationError);
    await expect(make(mockFetch([{ json: { errors: ['No columns'] } }])).generate({})).rejects.toThrow(/No columns/);
    await expect(make(mockFetch([{ json: { billingStop: { message: 'No credit.' } } }])).generate({})).rejects.toBeInstanceOf(BudgetError);
    const busy = mockFetch(() => ({ json: job('GENERATING') }));
    await expect(make(busy).waitForJob('job_1', { intervalMs: 10, timeoutMs: 5, sleep: noSleep })).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe('helpers', () => {
  const rows = [
    { question: { textValue: 'Where is order A1001?' }, expected: 'Says it shipped', id: 'r1' },
    { question: 'Cancel order A1002', expected: 'Cancels after confirming', id: 'r2' },
  ];

  it('toEvalCases maps columns to grade cases', () => {
    expect(toEvalCases(rows, { user: 'question', expectedOutcome: 'expected', externalId: 'id', agentInstructions: 'You help with orders.' })).toEqual([
      { agentInstructions: 'You help with orders.', turns: [{ role: 'USER', content: 'Where is order A1001?' }], expectedOutcome: 'Says it shipped', externalId: 'r1' },
      { agentInstructions: 'You help with orders.', turns: [{ role: 'USER', content: 'Cancel order A1002' }], expectedOutcome: 'Cancels after confirming', externalId: 'r2' },
    ]);
    const custom = toEvalCases(rows, { agentInstructions: (r) => `Case ${String(r['id'])}`, turns: (r) => [{ role: 'user', content: String(r['question']) }, { role: 'assistant', content: 'ok' }] });
    // The evals API's roles are USER and ASSISTANT; lower case from a custom builder is upper-cased.
    expect(custom[1]).toEqual({ agentInstructions: 'Case r2', turns: [{ role: 'USER', content: 'Cancel order A1002' }, { role: 'ASSISTANT', content: 'ok' }] });
    expect(() => toEvalCases(rows, { user: 'nope', agentInstructions: 'x' })).toThrow(/Row 0/);
  });

  it('toSeed gives plain rows, optionally only some columns', () => {
    expect(toSeed(rows, ['question', 'id'])).toEqual([{ question: 'Where is order A1001?', id: 'r1' }, { question: 'Cancel order A1002', id: 'r2' }]);
    expect(toSeed([{ n: { integerValue: 0 }, b: { booleanValue: false }, empty: { columnType: 'SHORT_TEXT' } }])).toEqual([{ n: 0, b: false, empty: null }]);
    expect(cellToValue({ other: 1 })).toEqual({ other: 1 });
  });
});
