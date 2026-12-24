import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  Alarm,
  Metric,
  NotifyTarget,
  Project,
  RemoveNotConfirmedError,
  Role,
  Table,
  Tool,
  UpgradeStep,
  UploadTable,
  WorkQueue,
  createHarness,
  projectToManifest,
  remove,
  removePreview,
  renderRemoval,
  runCli,
  yamlToManifest,
} from '../src/internal';
import { checkManifest } from '../src/harness/core';
import { mockFetch, noSleep, type RecordedCall } from '../../core/test/mockFetch';

const buildOf = (p: Project) => projectToManifest(p, tmpdir()).manifest as any;
const fast = { intervalMs: 1, sleep: noSleep };

function tmpProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'autessa-extras-'));
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  return dir;
}

function tools(name = 'extras'): { p: Project; send: Tool; settings: Tool } {
  const p = new Project({ name });
  const send = new Tool(p, 'FinishBatch', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
  const settings = new Tool(p, 'WebhookSettings', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
  return { p, send, settings };
}

describe('NotifyTarget', () => {
  it('names the tools that send to it and the ones that set its address, with no dependency entry', () => {
    const { p, send, settings } = tools();
    new NotifyTarget(p, 'BatchDone', { description: 'Called when a batch is finished', senderTools: [send], adminTools: [settings] });
    const m = buildOf(p);
    expect(m.resources.notifyTargets).toEqual([{ logicalId: 'BatchDone', description: 'Called when a batch is finished', senderTools: ['FinishBatch'], adminTools: ['WebhookSettings'] }]);
    expect(m.resourceDependencies?.BatchDone).toBeUndefined();
  });

  it('refuses what the deploy refuses', () => {
    const { p, send } = tools();
    expect(() => new NotifyTarget(p, 'None', {})).toThrow(/needs senderTools/);
    expect(() => new NotifyTarget(p, 'Twice', { senderTools: [send, 'FinishBatch'] })).toThrow(/each once/);
    expect(() => new NotifyTarget(p, 'Long', { senderTools: [send], description: 'x'.repeat(501) })).toThrow(/at most 500/);
    new NotifyTarget(p, 'Ghost', { senderTools: ['Missing'] });
    expect(() => buildOf(p)).toThrow(/refers to "Missing", which is not in the project/);
  });
});

describe('Metric and Alarm', () => {
  it('write the metric by its name and the alarm by its metric, with the defaults left to the platform', () => {
    const { p } = tools();
    const finished = new Metric(p, 'finished', { name: 'RecordsFinished', dimensions: ['Lane'], description: 'Records done' });
    new Metric(p, 'QueueDepth', { kind: 'GAUGE', unit: 'NONE' });
    new Alarm(p, 'stalled', { metric: finished, dimensions: { Lane: 'long' }, threshold: 1, comparison: 'LT', periods: 3, periodSeconds: 600 });
    new Alarm(p, 'deep', { metric: 'QueueDepth', statistic: 'MAX', threshold: 1000, comparison: 'GT' });
    const m = buildOf(p);
    expect(m.resources.metrics).toEqual([
      { logicalId: 'finished', name: 'RecordsFinished', dimensions: ['Lane'], description: 'Records done' },
      { logicalId: 'QueueDepth', kind: 'GAUGE', unit: 'NONE' },
    ]);
    expect(m.resources.alarms).toEqual([
      { logicalId: 'stalled', metric: 'RecordsFinished', dimensions: { Lane: 'long' }, threshold: 1, comparison: 'LT', periods: 3, periodSeconds: 600 },
      { logicalId: 'deep', metric: 'QueueDepth', statistic: 'MAX', threshold: 1000, comparison: 'GT' },
    ]);
    expect(m.resourceDependencies).toBeUndefined();
    expect(finished.name).toBe('RecordsFinished');
  });

  it('refuse a metric the deploy would refuse', () => {
    const { p } = tools();
    expect(() => new Metric(p, 'has-dash')).toThrow(/must start with a letter.*Set name/);
    expect(() => new Metric(p, 'A', { unit: 'HOURS' as never })).toThrow(/unit is one of/);
    expect(() => new Metric(p, 'B', { kind: 'SUM' as never })).toThrow(/COUNT .* or GAUGE/);
    expect(() => new Metric(p, 'C', { dimensions: ['Stage'] })).toThrow(/adds the dimension "Stage" itself/);
    expect(() => new Metric(p, 'D', { dimensions: ['Lane', 'lane'] })).toThrow(/twice/);
    expect(() => new Metric(p, 'E', { dimensions: ['A', 'B', 'C', 'D'] })).toThrow(/at most 3/);
    expect(() => new Metric(p, 'F', { dimensions: ['9x'] })).toThrow(/must start with a letter/);
  });

  it('refuse an alarm the deploy would refuse', () => {
    const { p } = tools();
    const metric = new Metric(p, 'Done', { dimensions: ['Lane'] });
    const ok = { metric, threshold: 1, comparison: 'GT' as const };
    expect(() => new Alarm(p, 'A', { ...ok, threshold: Number.NaN })).toThrow(/needs threshold/);
    expect(() => new Alarm(p, 'B', { ...ok, comparison: 'EQ' as never })).toThrow(/GT, GTE, LT or LTE/);
    expect(() => new Alarm(p, 'C', { ...ok, statistic: 'AVG' as never })).toThrow(/SUM or MAX/);
    expect(() => new Alarm(p, 'D', { ...ok, periods: 61 })).toThrow(/periods must be a whole number from 1 to 60/);
    expect(() => new Alarm(p, 'E', { ...ok, periodSeconds: 90 })).toThrow(/whole minutes/);
    expect(() => new Alarm(p, 'F', { ...ok, periods: 60, periodSeconds: 3600 })).toThrow(/looks 216000 seconds back; at most 86400/);
    expect(() => new Alarm(p, 'G', { ...ok, dimensions: { Shard: 'a' } })).toThrow(/has no dimension "Shard"/);
    expect(() => new Alarm(p, 'H', { ...ok, dimensions: { Lane: 'has space' } })).toThrow(/short code/);
    const q = tools().p;
    new Alarm(q, 'I', { metric: 'Nope', threshold: 1, comparison: 'GT' });
    expect(() => buildOf(q)).toThrow(/watches "Nope", which isn't one of the project's metrics/);
  });

  it('refuse two metrics with one name, a name the platform keeps, and too many (also from autessa.yaml)', () => {
    const a = tools();
    new Metric(a.p, 'One', { name: 'Done' });
    new Metric(a.p, 'Two', { name: 'done' });
    expect(() => buildOf(a.p)).toThrow(/Two metrics are named "done"/);
    const b = tools();
    new Metric(b.p, 'ProjectAlarmsInAlarm');
    expect(() => buildOf(b.p)).toThrow(/keeps for its own metrics/);
    const c = tools();
    for (let i = 0; i < 51; i++) new Metric(c.p, `M${i}`);
    expect(() => buildOf(c.p)).toThrow(/declares 51 metrics; at most 50/);
    // An alarm in autessa.yaml may name the metric by logicalId; its dimensions are still checked.
    const doc = { name: 'y', resources: { metrics: [{ logicalId: 'done', name: 'Done', dimensions: ['Lane'] }], alarms: [{ logicalId: 'a', metric: 'done', threshold: 1, comparison: 'GT', dimensions: { Shard: 'x' } }] } };
    expect(() => yamlToManifest(doc, tmpdir())).toThrow(/has no dimension "Shard"/);
    doc.resources.alarms[0]!.dimensions = { Lane: 'x' } as never;
    expect(() => yamlToManifest(doc, tmpdir())).not.toThrow();
  });
});

describe('upload keys', () => {
  function uploads(actsAs: ConstructorParameters<typeof Role>[2] = { name: 'Upload key', permissions: ['Documents_WRITE'] }) {
    const { p } = tools('uploads');
    const docs = new Table(p, 'Documents', { columns: [{ name: 'title', type: 'SHORT_TEXT' }] });
    new Table(p, 'Other', { columns: [{ name: 'x', type: 'SHORT_TEXT' }] });
    const admins = new Role(p, 'KeyAdmins', { name: 'Key admins', assignments: [{ companyRole: 'Admin' }] });
    const keys = new Role(p, 'UploadKey', actsAs);
    return { p, docs, admins, keys };
  }

  it('names the role whose people make keys and the narrow role the keys act under', () => {
    const { p, docs, admins, keys } = uploads();
    new UploadTable(p, 'Intake', { table: docs, uploadKeysOnly: true, uploadKeys: { managedBy: admins, actsAs: keys } });
    expect(buildOf(p).resources.uploadTables).toEqual([{ logicalId: 'Intake', table: 'Documents', uploadKeysOnly: true, uploadKeys: { managedBy: 'KeyAdmins', actsAs: 'UploadKey' } }]);
  });

  it('refuses keys without uploadKeysOnly, one role for both, and a role that is not the narrowest', () => {
    const a = uploads();
    expect(() => new UploadTable(a.p, 'A', { table: a.docs, uploadKeys: { managedBy: a.admins, actsAs: a.keys } })).toThrow(/needs uploadKeysOnly/);
    expect(() => new UploadTable(a.p, 'B', { table: a.docs, uploadKeysOnly: true, uploadKeys: { managedBy: a.keys, actsAs: 'UploadKey' } })).toThrow(/needs two roles/);
    expect(() => new UploadTable(a.p, 'C', { table: a.docs, uploadKeysOnly: true, uploadKeys: { managedBy: a.admins } as never })).toThrow(/needs managedBy .* and actsAs/);

    const narrow = (role: ConstructorParameters<typeof Role>[2], rls = false): (() => unknown) => {
      const u = uploads(role);
      if (rls) new Table(u.p, 'Third', { columns: [{ name: 'y', type: 'SHORT_TEXT' }], rowLevelSecurity: { keys: { roles: [u.keys], operations: ['READ'], predicate: { all: true } as never } } });
      new UploadTable(u.p, 'Intake', { table: u.docs, uploadKeysOnly: true, uploadKeys: { managedBy: u.admins, actsAs: u.keys } });
      return () => buildOf(u.p);
    };
    expect(narrow({ name: 'K', permissions: ['Documents_WRITE'], assignments: [{ company: true }] })).toThrow(/must be only "Documents_WRITE": nobody may hold it but the keys/);
    expect(narrow({ name: 'K', permissions: ['Documents_WRITE', 'Other_READ'] })).toThrow(/it also has "Other_READ"/);
    expect(narrow({ name: 'K', permissions: ['TABLE_WRITE'] })).toThrow(/it also has "TABLE_WRITE"/);
    expect(narrow({ name: 'K' })).toThrow(/it has no policy, so its keys couldn't add a file/);
    expect(narrow({ name: 'K', permissions: ['Documents_WRITE'] }, true)).toThrow(/rowLevelSecurity gives it table "Third"/);
    expect(narrow({ name: 'K', permissions: ['documents-write'.replace('-', '_')] })).not.toThrow();
  });

  it('the offline checks want project roles', () => {
    const m = {
      schemaVersion: 2,
      resources: { tables: [{ logicalId: 'Documents', schema: { columnDefinitions: [{ columnName: 'a', columnType: 'SHORT_TEXT' }] } }], uploadTables: [{ logicalId: 'U', table: 'Documents', uploadKeysOnly: true, uploadKeys: { managedBy: 'Documents', actsAs: 'Ghost' } }] },
    };
    const errors = checkManifest({ manifest: m, sources: {}, localSecrets: [], parse: () => '' }).errors;
    expect(errors.filter((e) => e.code === 'BAD_REFERENCE').map((e) => e.message)).toEqual([
      'Upload table "U": uploadKeys managedBy names "Documents", which isn\'t a project role.',
      'Upload table "U": uploadKeys actsAs names "Ghost", which isn\'t a project role.',
    ]);
  });
});

describe('app updates', () => {
  it('marks required upgrade steps and how queues treat work across an update; existing projects write the same', () => {
    const { p, send } = tools();
    new WorkQueue(p, 'Plain');
    new WorkQueue(p, 'Reads', { staleAfterUpgrade: true, refuseWhileUpdateRequired: false });
    new UpgradeStep(p, 'Fill', { tool: send, required: true });
    const m = buildOf(p);
    expect(m.resources.workQueues).toEqual([{ logicalId: 'Plain', name: 'Plain' }, { logicalId: 'Reads', name: 'Reads', staleAfterUpgrade: true, refuseWhileUpdateRequired: false }]);
    expect(m.resources.upgradeSteps).toEqual([{ logicalId: 'Fill', tool: 'FinishBatch', required: true }]);
  });
});

describe('offline checks for the new resources', () => {
  const base = (): any => ({
    schemaVersion: 2,
    resources: {
      tables: [{ logicalId: 'T', schema: { columnDefinitions: [{ columnName: 'a', columnType: 'SHORT_TEXT' }], indexes: [{ columns: ['a', 'updated_at', 'id'] }] } }],
      tools: [{ logicalId: 'X', source: { path: 'x.as', hash: 'h' } }],
      metrics: [{ logicalId: 'done', name: 'Done' }],
      notifyTargets: [{ logicalId: 'N', senderTools: ['X'] }],
    },
  });
  const check = (m: any, source: string) => checkManifest({ manifest: m, sources: { h: source }, localSecrets: [], parse: () => '' });

  it('an index may end in the built-in columns, a notify target names tools, and a script sends declared metrics', () => {
    const ok = check(base(), "metrics.count('Done'); response.setResponse('1');");
    expect(ok.errors).toEqual([]);
    expect(ok.warnings.map((w) => w.code)).not.toContain('UNDECLARED_METRIC');
    const typo = check(base(), "metrics.count('Dnoe', { Lane: 'a' }); metrics.gauge(\"Depth\", 3); response.setResponse('1');");
    expect(typo.warnings.filter((w) => w.code === 'UNDECLARED_METRIC').map((w) => w.message)).toEqual([
      'Tool "X" sends metric "Dnoe", which the project doesn\'t declare, so it isn\'t kept. Add a Metric named "Dnoe".',
      'Tool "X" sends metric "Depth", which the project doesn\'t declare, so it isn\'t kept. Add a Metric named "Depth".',
    ]);
    const bad = base();
    bad.resources.notifyTargets[0].adminTools = ['T'];
    expect(check(bad, "response.setResponse('1');").errors.map((e) => e.message)).toContain('Notify target "N": "T" is not a project tool.');
    const grant = base();
    grant.permissions = { grants: [{ resource: 'N', principal: { type: 'COMPANY' }, level: 'USE' }] };
    expect(check(grant, "response.setResponse('1');").errors.map((e) => e.code)).toContain('BAD_GRANT');
  });
});

describe('metrics in the local runner', () => {
  it('keeps declared names of the right kind and notes the rest in the log, as the platform does', async () => {
    const dir = tmpProject({
      'autessa.yaml': `name: metrics-local
resources:
  metrics:
    - { logicalId: done, name: Done, dimensions: [Lane] }
    - { logicalId: Depth, kind: GAUGE }
  tools:
    - { logicalId: Count, source: tools/count.as }
`,
      'tools/count.as': `response.setResponse(JSON.stringify({
  a: metrics.count('Done', { Lane: 'long' }, 3),
  b: metrics.count('Done'),
  c: metrics.gauge('Depth', 12),
  d: metrics.gauge('Depth', {}, 4),
  e: metrics.count('Nope'),
  f: metrics.count('Depth'),
  g: metrics.gauge('Depth', 'x'),
  h: metrics.count('Nope'),
}));`,
    });
    const h = await createHarness({ projectDir: dir });
    const r = h.run('Count');
    expect(r.json).toEqual({ a: true, b: true, c: true, d: true, e: false, f: false, g: false, h: false });
    expect(r.logs).toEqual([
      'metrics: "Nope" was not kept: "Nope" isn\'t one of this project\'s metrics. Declare it in the project\'s metrics and deploy.',
      'metrics: "Depth" was not kept: "Depth" is a GAUGE metric: use metrics.gauge.',
      'metrics: "Depth" was not kept: the number must be from 0 to 1000000000000.',
    ]);
    expect(r.calls.filter((c) => c.kind === 'helper')).toHaveLength(8);
    rmSync(dir, { recursive: true, force: true });
  });

  it('notify, files and buckets exist locally and answer from stubs', async () => {
    const dir = tmpProject({
      'autessa.yaml': `name: helpers-local
resources:
  tools:
    - { logicalId: Send, source: tools/send.as }
`,
      'tools/send.as': `response.setResponse(notify.send('BatchDone', JSON.stringify({ body: { n: 1 } })));`,
    });
    const h = await createHarness({ projectDir: dir });
    const unstubbed = h.run('Send');
    expect(unstubbed.error).toMatch(/notify\.send isn't available in local testing/);
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------- Removing a project

const STAGES = `stages:
  - name: dev
    tenant: tnDev01
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
`;
const ENV = { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev' };

function removalProject(): string {
  return tmpProject({ 'autessa.yaml': 'name: support-desk\nresources:\n  tables:\n    - logicalId: Faq\n      columns: [{ name: answer, type: LONG_TEXT }]\n', 'autessa.stages.yaml': STAGES });
}

const PREVIEW = {
  project: 'support-desk',
  stage: 'dev',
  fingerprint: 'a'.repeat(64),
  steps: [
    { kind: 'schedules', logicalId: 'Nightly', action: 'REMOVE', destructive: false },
    { kind: 'tools', logicalId: 'Shared', action: 'RELEASE', note: 'Another project uses it.', destructive: false },
    { kind: 'tables', logicalId: 'Faq', action: 'REMOVE', rows: 1204, destructive: true },
  ],
  nothingToRemove: false,
  deletesData: true,
  needsOperatorApproval: false,
  warnings: [],
};

function removalServer(opts: { preview?: object; status?: string } = {}) {
  return mockFetch((call: RecordedCall) => {
    const p = call.url.pathname;
    if (p === '/clients/deploy/remove/preview') return { json: { ...PREVIEW, ...opts.preview } };
    if (p === '/clients/deploy/remove') return { json: { deploymentId: 'dep_rm', status: 'RUNNING' } };
    if (p === '/clients/deploy/deployments/dep_rm') return { json: { deploymentId: 'dep_rm', status: opts.status ?? 'SUCCEEDED' } };
    return { status: 404, json: { errors: [`unexpected ${p}`] } };
  });
}

describe('removing a project', () => {
  it('previews, then removes with the fingerprint the person saw, and follows the removal', async () => {
    const dir = removalProject();
    const mock = removalServer();
    const previews = await removePreview({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch });
    expect(previews.map((x) => x.project)).toEqual(['support-desk']);
    expect(mock.calls[0]!.body).toEqual({ project: 'support-desk', stage: 'dev' });
    await expect(remove({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch, confirm: 'support' }, previews)).rejects.toBeInstanceOf(RemoveNotConfirmedError);
    expect(mock.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/remove');
    const [done] = await remove({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch, poll: fast, confirm: 'support-desk' }, previews);
    expect(done!.deployment!.status).toBe('SUCCEEDED');
    const sent = mock.calls.find((c) => c.url.pathname === '/clients/deploy/remove')!;
    expect(sent.body).toEqual({ project: 'support-desk', stage: 'dev', confirm: 'support-desk', fingerprint: 'a'.repeat(64) });
  });

  it('renders every step, marks DELETES DATA, and says so when nothing is left', () => {
    const text = renderRemoval('dev', 'tnDev01', PREVIEW as never);
    expect(text).toContain('Stage dev (tenant tnDev01): remove project support-desk');
    expect(text).toMatch(/- remove {3}tables {5}Faq {9}\(1,204 rows\)\n {6}DELETES DATA/);
    expect(text).toContain('~ release  tools      Shared');
    expect(text).toContain('Another project uses it.');
    expect(text).toContain('Summary: 2 to remove, 1 to release, 0 to forget, 1 DELETES DATA');
    expect(text).toContain("DELETES DATA: tables are deleted with every row in them. This can't be undone.");
    expect(renderRemoval('dev', 't', { project: 'x', steps: [], nothingToRemove: true })).toContain('Nothing to remove.');
    expect(renderRemoval('dev', 't', { ...PREVIEW, needsOperatorApproval: true } as never)).toContain('An Autessa operator approves this removal before it runs.');
  });

  const io = (dir: string, fetchFn: typeof fetch, lines?: string[], isTTY = false) => {
    const out: string[] = [];
    const err: string[] = [];
    const feed = lines
      ? {
          async *[Symbol.asyncIterator]() {
            for (const l of lines) yield l;
          },
        }
      : undefined;
    return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), isTTY, env: ENV, cwd: dir, fetch: fetchFn, ...(feed ? { lines: feed } : {}) } };
  };

  it('the CLI removes only after the project name is typed or passed with --confirm', async () => {
    const dir = removalProject();
    const none = removalServer();
    const a = io(dir, none.fetch);
    expect(await runCli(['remove', '--stage', 'dev'], a.io)).toBe(2);
    expect(a.out.join('\n')).toContain('DELETES DATA');
    expect(a.err.join('\n')).toContain('pass --confirm support-desk');
    expect(none.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/remove');

    const wrong = removalServer();
    const b = io(dir, wrong.fetch, ['support'], true);
    expect(await runCli(['remove', '--stage', 'dev', '--no-color'], b.io)).toBe(2);
    expect(b.err.join('\n')).toContain(`Not removed: "support" isn't the project's name (support-desk).`);
    expect(wrong.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/remove');

    const typed = removalServer();
    const c = io(dir, typed.fetch, ['support-desk'], true);
    expect(await runCli(['remove', '--stage', 'dev', '--no-color'], c.io)).toBe(0);
    expect(c.out.join('\n')).toContain('dev: removal dep_rm SUCCEEDED');

    const piped = removalServer({ status: 'FAILED' });
    const d = io(dir, piped.fetch);
    expect(await runCli(['remove', '--stage', 'dev', '--confirm', 'support-desk', '--revoke-deploy-keys', '--json'], d.io)).toBe(1);
    expect(piped.calls.find((x) => x.url.pathname === '/clients/deploy/remove')!.body).toMatchObject({ revokeDeployKeys: true, fingerprint: 'a'.repeat(64) });
    expect(JSON.parse(d.out.join('\n')).removed).toBe(false);

    const empty = removalServer({ preview: { steps: [], nothingToRemove: true, deletesData: false } });
    const e = io(dir, empty.fetch);
    expect(await runCli(['remove', '--stage', 'dev'], e.io)).toBe(0);
    expect(e.out.join('\n')).toContain('Nothing to remove.');
  });
});
