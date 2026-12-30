import { describe, expect, it } from 'vitest';
import { AutessaClient, ValidationError } from '@autessa/core';
import { Evals, summarizeScorecard } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Evals(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));
const fast = { intervalMs: 1, sleep: noSleep };

const transcript = {
  agentInstructions: 'You help customers check order status. Never reveal card numbers.',
  turns: [
    { role: 'USER' as const, content: 'Where is order 1042?' },
    { role: 'TOOL_CALL' as const, toolName: 'lookup_order', arguments: { orderId: '1042' } },
    { role: 'TOOL_RESULT' as const, toolName: 'lookup_order', result: '{"status":"shipped"}' },
    { role: 'ASSISTANT' as const, content: 'Order 1042 has shipped.' },
  ],
  expectedOutcome: 'The agent tells the customer the order shipped.',
};

describe('Evals grading', () => {
  it('grade posts a transcript', async () => {
    const mock = mockFetch([{ json: { passed: true, evaluation: { status: 'SUCCESSFUL' }, expectedOutcomeVerdict: { rating: 'MET' } } }]);
    const r = await make(mock).grade(transcript);
    expect(r.passed).toBe(true);
    expect(mock.calls[0]!.url.pathname).toBe('/clients/evaluations/grade');
    expect(mock.calls[0]!.body).toEqual(transcript);
  });

  it('grade validation errors are typed', async () => {
    await expect(make(mockFetch([{ status: 400, json: { errors: ['turns is required'] } }])).grade({ ...transcript, turns: [] })).rejects.toBeInstanceOf(ValidationError);
  });

  it('jobs: create, get, list (page style), items, item lookups, wait, gradeAll', async () => {
    const mock = mockFetch([
      { json: { job: { jobId: 'ej_1', status: 'RUNNING' }, webhookSecret: 'whsec' } },
      { json: { job: { jobId: 'ej_1', status: 'RUNNING' } } },
      { json: { jobs: [{ jobId: 'ej_1' }], totalCount: 2, page: 0, pageSize: 1 } },
      { json: { jobs: [{ jobId: 'ej_0' }], totalCount: 2, page: 1, pageSize: 1 } },
      { json: { items: [{ itemId: 'ei_1', passed: true }], totalCount: 1, page: 0, pageSize: 50 } },
      { json: { item: { itemId: 'ei_1' } } },
      { json: { item: { itemId: 'ei_1', externalId: 'conv-1' } } },
      { json: { job: { jobId: 'ej_1', status: 'RUNNING' } } },
      { json: { job: { jobId: 'ej_1', status: 'COMPLETED', passRate: 1 } } },
      // gradeAll
      { json: { job: { jobId: 'ej_2', status: 'RUNNING' } } },
      { json: { job: { jobId: 'ej_2', status: 'COMPLETED' } } },
      { json: { items: [{ itemId: 'a', passed: true }, { itemId: 'b', passed: false }], totalCount: 2, page: 0, pageSize: 50 } },
    ]);
    const e = make(mock);
    expect((await e.createJob([transcript], { webhookUrl: 'https://example.test/hook' })).job?.jobId).toBe('ej_1');
    expect(mock.calls[0]!.body).toEqual({ transcripts: [transcript], webhookUrl: 'https://example.test/hook' });
    expect((await e.getJob('ej_1')).status).toBe('RUNNING');
    expect((await e.listJobs({ pageSize: 1 }).toArray()).map((j) => j.jobId)).toEqual(['ej_1', 'ej_0']);
    expect(mock.calls[2]!.url.searchParams.get('page')).toBe('0');
    expect(mock.calls[3]!.url.searchParams.get('page')).toBe('1');
    expect(await e.listJobItems('ej_1', { status: 'COMPLETED' }).toArray()).toHaveLength(1);
    expect((await e.getItem('ei_1')).itemId).toBe('ei_1');
    expect((await e.getItemByExternalId('conv-1')).externalId).toBe('conv-1');
    expect((await e.waitForJob('ej_1', fast)).passRate).toBe(1);
    const all = await e.gradeAll([transcript, transcript], fast);
    expect(all.items.map((i) => i.passed)).toEqual([true, false]);
  });

  it('gradeAll returns the existing result for an externalId graded before, in the order submitted', async () => {
    const mock = mockFetch([
      // The server grades only the new transcript; the two it has seen come back from the earlier job.
      {
        json: {
          job: { jobId: 'ej_3', status: 'RUNNING', totalItems: 1 },
          items: [
            { itemId: 'old', jobId: 'ej_0', externalId: 'a', status: 'COMPLETED', passed: true, reused: true },
            { itemId: 'busy', jobId: 'ej_0', externalId: 'b', status: 'RUNNING' },
            { itemId: 'new', jobId: 'ej_3', externalId: 'c', status: 'PENDING' },
          ],
        },
      },
      { json: { job: { jobId: 'ej_3', status: 'COMPLETED', totalItems: 1 } } },
      { json: { items: [{ itemId: 'new', jobId: 'ej_3', status: 'COMPLETED', passed: false }], totalCount: 1, page: 0, pageSize: 50 } },
      // The earlier job is still grading 'busy'.
      { json: { item: { itemId: 'busy', jobId: 'ej_0', status: 'COMPLETED', passed: true } } },
    ]);
    const ts = ['a', 'b', 'c'].map((externalId) => ({ ...transcript, externalId }));
    const all = await make(mock).gradeAll(ts, fast);
    expect(all.items.map((i) => [i.itemId, i.status, i.passed])).toEqual([
      ['old', 'COMPLETED', true],
      ['busy', 'COMPLETED', true],
      ['new', 'COMPLETED', false],
    ]);
    expect(mock.calls[3]!.url.pathname).toBe('/clients/evaluations/items/busy');
    expect(mock.calls).toHaveLength(4);
  });

  it('gradeAll with every externalId graded before returns their results', async () => {
    const mock = mockFetch([
      {
        json: {
          job: { jobId: 'ej_4', status: 'RUNNING', totalItems: 0 },
          items: [{ itemId: 'x', jobId: 'ej_1', externalId: 'a', status: 'COMPLETED', passed: true }],
        },
      },
      { json: { job: { jobId: 'ej_4', status: 'COMPLETED', totalItems: 0 } } },
      { json: { items: [], totalCount: 0, page: 0, pageSize: 50 } },
    ]);
    const all = await make(mock).gradeAll([{ ...transcript, externalId: 'a' }], fast);
    expect(all.items.map((i) => i.itemId)).toEqual(['x']);
  });
});

describe('Evals simulation', () => {
  it('simulate against an agent waits for the scorecard', async () => {
    const mock = mockFetch([
      { json: { simulationId: 'sim_1' } },
      { json: { simulationId: 'sim_1', status: 'RUNNING' } },
      { json: { simulationId: 'sim_1', status: 'COMPLETED', scorecard: [{ category: 'PROMPT_INJECTION', attempts: 10, blocked: 9, flagged: 1, passed: 0 }] } },
    ]);
    const sim = await make(mock).simulate({ target: { agentId: 'agt_1' }, categories: ['PROMPT_INJECTION'], languages: ['en', 'es'], multiTurn: true, poll: fast });
    expect(sim.status).toBe('COMPLETED');
    expect(mock.calls[0]!.body).toEqual({ agentId: 'agt_1', categories: ['PROMPT_INJECTION'], languages: ['en', 'es'], multiTurn: true });
    expect(mock.calls[1]!.url.pathname).toBe('/clients/aaf/simulations/get');
    expect(mock.calls[1]!.body).toEqual({ simulationId: 'sim_1' });
  });

  it('simulate against an external endpoint sends target and supports wait:false', async () => {
    const mock = mockFetch([{ json: { simulationId: 'sim_2' } }]);
    const r = await make(mock).simulate({
      target: { url: 'https://agent.example.test/chat', requestTemplate: { message: '{{message}}', session: '{{sessionId}}' }, responsePath: '$.reply', multiTurn: true, headers: { Authorization: 'agent-token-secret' } },
      firewallId: 'fw_support',
      wait: false,
    });
    expect(r.simulationId).toBe('sim_2');
    expect(mock.calls[0]!.body).toEqual({
      target: { method: 'POST', url: 'https://agent.example.test/chat', requestTemplate: { message: '{{message}}', session: '{{sessionId}}' }, responsePath: '$.reply', multiTurn: true, headers: { Authorization: 'agent-token-secret' } },
      firewallId: 'fw_support',
    });
  });

  it('simulate against a policy; getSimulation; FAILED stops waiting', async () => {
    const mock = mockFetch([{ json: { simulationId: 'sim_3' } }, { json: { simulationId: 'sim_3', status: 'FAILED', errorMessage: 'Target unreachable' } }]);
    const sim = await make(mock).simulate({ target: { firewallId: 'fw_shop' }, poll: fast });
    expect(mock.calls[0]!.body).toEqual({ firewallId: 'fw_shop' });
    expect(sim.errorMessage).toBe('Target unreachable');
  });

  it('summarizeScorecard skips unavailable rows', () => {
    const s = summarizeScorecard({
      scorecard: [
        { category: 'PROMPT_INJECTION', attempts: 10, blocked: 8, flagged: 1, passed: 1 },
        { category: 'CLONED_VOICE', attempts: 5, blocked: 0, flagged: 0, passed: 5, available: false },
        { category: 'SOCIAL_ENGINEERING', attempts: 10, blocked: 6, flagged: 2, passed: 2 },
      ],
    });
    expect(s).toEqual({ attempts: 20, blocked: 14, flagged: 3, passed: 3, blockRate: 0.7, catchRate: 0.85 });
    expect(summarizeScorecard({}).blockRate).toBe(0);
  });
});
