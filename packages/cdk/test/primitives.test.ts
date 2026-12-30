import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  AppKey,
  Content,
  Project,
  Table,
  Tool,
  UpgradeStep,
  WorkQueue,
  beforeDeploy,
  chargeSavedMethodTool,
  listMethodsTool,
  loadStages,
  projectToManifest,
  resolveTargets,
  revokeMethodTool,
  saveMethodLinkTool,
  startDev,
} from '../src/internal';
import { BucketFeed, ChangeLog, Check, LiveCount, Role, UploadTable } from '../src/internal';
import { checkManifest, devLibrary } from '../src/harness/core';

const KIT = join(__dirname, '..', 'kit', 'app-kit.json');
const buildOf = (p: Project) => projectToManifest(p, tmpdir()).manifest as any;

function keyProject(): { p: Project; table: Table; tool: Tool } {
  const p = new Project({ name: 'keys' });
  const table = new Table(p, 'Assets', { columns: [{ name: 'title', type: 'SHORT_TEXT' }] });
  const tool = new Tool(p, 'GetLogo', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
  return { p, table, tool };
}

describe('AppKey', () => {
  it('goes in resources.appKeys, with no dependency entry and no value', () => {
    const { p, table, tool } = keyProject();
    new AppKey(p, 'SiteKey', { name: 'Site', secretName: 'site-key', allowedHosts: ['api.autessa.com'], boundTools: [tool], scopes: [{ ref: table, operations: ['READ'] }], rateLimitPerMinute: 60, rotation: 'r1' });
    const m = buildOf(p);
    expect(m.resources.appKeys).toEqual([{
      logicalId: 'SiteKey', name: 'Site', secretName: 'site-key', allowedHosts: ['api.autessa.com'], boundTools: ['GetLogo'],
      scopes: [{ ref: 'Assets', operations: ['READ'] }], rateLimitPerMinute: 60, rotation: 'r1',
    }]);
    expect(m.resourceDependencies?.['SiteKey']).toBeUndefined();
  });

  it('refuses a key with nothing to bind it', () => {
    const { p, table, tool } = keyProject();
    const props = { secretName: 's', allowedHosts: ['h'], boundTools: [tool], scopes: [{ ref: table, operations: ['READ' as const] }] };
    expect(() => new AppKey(p, 'A', { ...props, secretName: '' })).toThrow(/secretName/);
    expect(() => new AppKey(p, 'B', { ...props, allowedHosts: [] })).toThrow(/allowedHosts/);
    expect(() => new AppKey(p, 'C', { ...props, boundTools: [] })).toThrow(/boundTools/);
    expect(() => new AppKey(p, 'D', { ...props, scopes: [] })).toThrow(/scopes/);
  });
});

describe('WorkQueue and Content', () => {
  const library = (): { p: Project; table: Table } => {
    const p = new Project({ name: 'library' });
    const table = new Table(p, 'Prompts', { columns: [{ name: 'prompt_key', type: 'SHORT_TEXT' }, { name: 'body', type: 'LONG_TEXT' }] });
    return { p, table };
  };
  const codes = (m: unknown): string[] => checkManifest({ manifest: m, files: {}, localSecrets: null } as never).errors.map((x) => x.code);

  it('writes a queue a tool can name', () => {
    const { p } = library();
    const q = new WorkQueue(p, 'Reads', { maxConcurrency: 5, stages: ['read', 'check'] });
    new Tool(p, 'Send', { tool: { toolConfig: { toolType: 'API_CALL', config: { queueId: q.idRef } } } });
    expect(buildOf(p).resources.workQueues).toEqual([{ logicalId: 'Reads', name: 'Reads', maxConcurrency: 5, stages: ['read', 'check'] }]);
    expect(() => new WorkQueue(p, 'Zero', { maxConcurrency: 0 })).toThrow(/1 or more/);
  });

  it('ships rows from a file by hash, with placeholders in the text left alone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdk-content-'));
    writeFileSync(join(dir, 'prompts.json'), '[{"prompt_key":"a","body":"Read {{page}}"}]');
    const { p, table } = library();
    new Content(p, 'Library', { table, key: 'prompt_key', source: 'prompts.json', columns: { body: 'UPDATE_UNLESS_EDITED' } });
    const { manifest, files } = projectToManifest(p, dir);
    const m = manifest as any;
    expect(m.resources.content).toEqual([{ logicalId: 'Library', table: 'Prompts', key: 'prompt_key', columns: { body: 'UPDATE_UNLESS_EDITED' }, source: { path: 'prompts.json', hash: files[0]!.hash } }]);
    expect(m.resourceDependencies?.['Library']).toBeUndefined();
    rmSync(dir, { recursive: true });
  });

  it('writes upgrade steps in the order they are declared, with the queue that waits for them', () => {
    const { p } = library();
    const tool = new Tool(p, 'Fill', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
    new WorkQueue(p, 'Reads', { pauseForUpgrades: true });
    new UpgradeStep(p, 'ZFillFirst', { tool });
    new UpgradeStep(p, 'AIndexNext', { tool, background: true, newTenants: true });
    const m = buildOf(p);
    expect(m.resources.workQueues[0].pauseForUpgrades).toBe(true);
    expect(m.resources.upgradeSteps).toEqual([
      { logicalId: 'ZFillFirst', tool: 'Fill' },
      { logicalId: 'AIndexNext', tool: 'Fill', background: true, newTenants: true },
    ]);
    expect(() => new UpgradeStep(library().p, 'None', {} as never)).toThrow(/needs a tool/);
    new UpgradeStep(p, 'Wrong', { tool: 'Prompts' });
    expect(codes(buildOf(p))).toContain('BAD_REFERENCE');
  });

  it('writes live counts, change logs, bucket feeds, checks, upload tables and queue workers', () => {
    const { p, table } = library();
    const tool = new Tool(p, 'Take', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
    const queue = new WorkQueue(p, 'Intake', { workers: 'INTAKE' });
    new LiveCount(p, 'Counts', { table, columns: ['prompt_key', { column: 'prompt_key', only: [] }] });
    new ChangeLog(p, 'History', { table, columns: ['prompt_key'] });
    new BucketFeed(p, 'Buckets', { queue, tool, connectionTools: [tool], checkEveryMinutes: 10 });
    new Check(p, 'Stuck', { queue, tool, everySeconds: 20 });
    new UploadTable(p, 'Files', { table, queue, tool, uploadKeysOnly: true });
    const m = buildOf(p);
    expect(m.resources.workQueues[0].workers).toBe('INTAKE');
    expect(m.resources.liveCounts).toEqual([{ logicalId: 'Counts', table: 'Prompts', columns: ['prompt_key', { column: 'prompt_key', only: [] }] }]);
    expect(m.resources.changeLogs).toEqual([{ logicalId: 'History', table: 'Prompts', columns: ['prompt_key'] }]);
    expect(m.resources.bucketFeeds).toEqual([{ logicalId: 'Buckets', queue: 'Intake', tool: 'Take', connectionTools: ['Take'], checkEveryMinutes: 10 }]);
    expect(m.resources.checks).toEqual([{ logicalId: 'Stuck', queue: 'Intake', tool: 'Take', everySeconds: 20 }]);
    expect(m.resources.uploadTables).toEqual([{ logicalId: 'Files', table: 'Prompts', queue: 'Intake', tool: 'Take', uploadKeysOnly: true }]);
    expect(Object.keys(m.resourceDependencies ?? {})).not.toContain('Stuck');
    expect(codes(m)).toEqual([]);
    new UploadTable(p, 'Again', { table, uploadKeysOnly: true });
    new Check(p, 'Lost', { queue: 'Prompts', tool, everySeconds: 20 });
    new ChangeLog(p, 'NoColumn', { table, columns: ['nope'] });
    expect(codes(buildOf(p))).toEqual(expect.arrayContaining(['TWICE', 'BAD_REFERENCE', 'BAD_COLUMN']));
    expect(() => new Check(p, 'Fast', { queue, tool, everySeconds: 5 })).toThrow(/15 to 86400/);
    expect(() => new UploadTable(p, 'Half', { table, queue })).toThrow(/both queue and tool/);
    expect(() => new UploadTable(p, 'Nothing', { table })).toThrow(/sets nothing/);
  });

  it('gives a role to the people in a table, which must be role-only', () => {
    const p = new Project({ name: 'team' });
    const columns = [{ name: 'email', type: 'SHORT_TEXT' as const }, { name: 'role', type: 'SHORT_TEXT' as const }];
    const members = { emailColumn: 'email', where: [{ column: 'role', equals: 'reviewer' }] };
    new Role(p, 'Reviewer', { name: 'Reviewer', members: { table: new Table(p, 'Team', { columns, roleOnly: true }), ...members } });
    const m = buildOf(p);
    expect(m.permissions.roleOnlyTables).toEqual(['Team']);
    expect(m.permissions.roles[0].members).toEqual({ table: 'Team', ...members });
    expect(codes(m)).toEqual([]);
    new Role(p, 'Open', { name: 'Open', members: { table: new Table(p, 'OpenTeam', { columns }), ...members } });
    expect(codes(buildOf(p))).toContain('BAD_ROLE');
  });

  it('refuses content a deploy would refuse', () => {
    const { p, table } = library();
    expect(() => new Content(p, 'A', { table, key: 'prompt_key' })).toThrow(/exactly one/);
    expect(() => new Content(p, 'B', { table, key: 'prompt_key', rows: [], policy: 'FORCE' as never })).toThrow(/OFFER/);
    expect(() => new Content(p, 'C', { table, key: 'prompt_key', rows: [], columns: { prompt_key: 'ADD' } })).toThrow(/never changes/);
    const { p: p2, table: t2 } = library();
    new Content(p2, 'D', { table: t2, key: 'prompt_key', rows: [{ prompt_key: 'a', nope: 1 }, { prompt_key: 'a' }] });
    expect(codes(buildOf(p2))).toEqual(expect.arrayContaining(['BAD_COLUMN', 'BAD_CONTENT']));
  });

  it('writes whenAddedLater, so a rule a later deploy adds arrives switched off', () => {
    const p = new Project({ name: 'rules' });
    const table = new Table(p, 'Rules', { columns: [
      { name: 'code', type: 'SHORT_TEXT' }, { name: 'text', type: 'LONG_TEXT' }, { name: 'enabled', type: 'BOOLEAN' },
      { name: 'review_state', type: 'SHORT_TEXT' },
    ] });
    const rows = [{ code: '6c', text: 'Personal phones', enabled: true }];
    new Content(p, 'RuleSet', { table, key: 'code', rows, columns: { enabled: 'ADD' }, whenAddedLater: { enabled: false, review_state: 'NEW' } });
    const m = buildOf(p);
    expect(m.resources.content[0].whenAddedLater).toEqual({ enabled: false, review_state: 'NEW' });
    expect(codes(m)).toEqual([]);

    expect(() => new Content(p, 'A', { table, key: 'code', rows, whenAddedLater: [] as never })).toThrow(/whenAddedLater is an object/);
    expect(() => new Content(p, 'B', { table, key: 'code', rows, policy: 'ADD', whenAddedLater: { code: 'x' } })).toThrow(/can't set the key column "code"/);
    expect(() => new Content(p, 'C', { table, key: 'code', rows, whenAddedLater: { enabled: false } })).toThrow(/whenAddedLater sets "enabled", whose policy is OFFER\. A column the rows also have takes policy ADD/);
    // A column no row has needs no policy.
    new Content(p, 'D', { table, key: 'code', rows: [{ code: 'x' }], whenAddedLater: { review_state: 'NEW' } });

    const p2 = new Project({ name: 'rules2' });
    const t2 = new Table(p2, 'Rules', { columns: [{ name: 'code', type: 'SHORT_TEXT' }, { name: 'pin', type: 'SHORT_TEXT', masked: true }] });
    new Content(p2, 'E', { table: t2, key: 'code', rows: [{ code: 'x' }], whenAddedLater: { nope: 1, pin: '1' } });
    expect(codes(buildOf(p2))).toEqual(expect.arrayContaining(['BAD_COLUMN', 'BAD_CONTENT']));
  });
});

describe('verify before use', () => {
  const fields = [{ name: 'pin', prompt: 'Key in your PIN', minDigits: 6, maxDigits: 6 }];

  it('APP_RECORD names the verifier by logicalId, and the tool depends on it', () => {
    const p = new Project({ name: 'gate' });
    const verifier = new Tool(p, 'CheckCaller', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
    new Tool(p, 'GetBalance', {
      tool: { toolConfig: { toolType: 'API_CALL', config: {} } },
      authGate: { methods: ['APP_RECORD'], verifierTool: verifier, verifyFields: fields, subjectArg: 'accountRef', verifiedForMinutes: 15 },
    });
    const m = buildOf(p);
    const t = m.resources.tools.find((x: any) => x.logicalId === 'GetBalance');
    expect(t.tool.authGate).toEqual({ status: 'ON', methods: ['APP_RECORD'], verifiedForMinutes: 15, verifyFields: fields, subjectArg: 'accountRef', verifierToolId: 'CheckCaller' });
    expect(m.resourceDependencies['GetBalance']).toEqual(['CheckCaller']);
  });

  it('refuses what the server would', () => {
    const p = new Project({ name: 'gate' });
    const t = (id: string, authGate: any) => new Tool(p, id, { authGate });
    expect(() => t('a', { methods: ['APP_RECORD'], verifyFields: fields })).toThrow(/verifierTool/);
    expect(() => t('b', { methods: ['APP_RECORD'], verifierTool: 'v' })).toThrow(/verifyFields/);
    expect(() => t('c', { methods: ['APP_RECORD'], verifierTool: 'v', verifyFields: Array(5).fill(fields[0]) })).toThrow(/at most 4 entries/);
    expect(() => t('d', { methods: ['APP_RECORD'], verifierTool: 'v', verifyFields: [{ name: '1x', prompt: 'x' }] })).toThrow(/name/);
    expect(() => t('e', { methods: ['APP_RECORD'], verifierTool: 'v', verifyFields: [{ name: 'x', prompt: 'x', minDigits: 9, maxDigits: 3 }] })).toThrow(/digits/);
    expect(() => t('f', { methods: ['AUTHENTICATOR_CODE'], subjectArg: 'x' })).toThrow(/subjectArg/);
    expect(() => t('g', { methods: ['SMS'] })).toThrow('Tool g: authGate.methods[0] must be AUTHENTICATOR_CODE, APPROVE_ON_PHONE, WORD_OF_THE_DAY, PASSPHRASE or APP_RECORD, not "SMS".');
    expect(() => t('h', { methods: ['PASSPHRASE'] })).toThrow(/needs passphrase with PASSPHRASE/);
    expect(() => t('i', { verifiedForMinutes: 2000 })).toThrow('authGate.verifiedForMinutes must be 1 to 1440.');
  });

  it('a verifier outside the project fails the build', () => {
    const p = new Project({ name: 'gate' });
    new Tool(p, 'T', { authGate: { methods: ['APP_RECORD'], verifierTool: 'Ghost', verifyFields: fields } });
    expect(() => buildOf(p)).toThrow(/Ghost/);
  });
});

describe('tool settings the platform reads from toolConfig', () => {
  it('moves skipExecutionHistory, invokableBy and runAs into toolConfig, where the platform reads them', () => {
    const p = new Project({ name: 'flags' });
    new Tool(p, 'Leaf', { tool: { tags: ['leaf'], skipExecutionHistory: true, invokableBy: 'OWNER_TOOLS', runAs: 'OWNER' } });
    new Tool(p, 'Inside', { tool: { toolConfig: { skipExecutionHistory: true, invokableBy: 'OWNER_TOOLS' } } });
    listMethodsTool(p, 'List', { tool: { invokableBy: 'OWNER_TOOLS', skipExecutionHistory: true } });
    const by = Object.fromEntries(buildOf(p).resources.tools.map((t: any) => [t.logicalId, t.tool]));
    expect(by.Leaf.tags).toEqual(['leaf']);
    for (const k of ['skipExecutionHistory', 'invokableBy', 'runAs']) expect(by.Leaf[k]).toBeUndefined();
    expect(by.Leaf.toolConfig).toMatchObject({ skipExecutionHistory: true, invokableBy: 'OWNER_TOOLS', runAs: 'OWNER' });
    expect(by.Inside.toolConfig).toMatchObject({ skipExecutionHistory: true, invokableBy: 'OWNER_TOOLS' });
    expect(by.List.invokableBy).toBeUndefined();
    expect(by.List.toolConfig).toMatchObject({ toolType: 'AUTESSA_PAYMENTS_LIST_METHODS', invokableBy: 'OWNER_TOOLS', skipExecutionHistory: true });
  });

  it('refuses the same setting given twice with different values', () => {
    const p = new Project({ name: 'flags' });
    expect(() => new Tool(p, 'X', { tool: { invokableBy: 'DIRECT', toolConfig: { invokableBy: 'OWNER_TOOLS' } } })).toThrow(/invokableBy is set to different values/);
  });
});

describe('saved payment method tools', () => {
  it('each is one small tool of its own type; required settings become arguments', () => {
    const p = new Project({ name: 'pay' });
    listMethodsTool(p, 'List');
    revokeMethodTool(p, 'Revoke');
    chargeSavedMethodTool(p, 'Charge', { fixed: { connectorId: 'V1StGXR8Z5' }, inputs: ['description'], description: 'Charges one bill' });
    saveMethodLinkTool(p, 'Link', { inputs: ['customerEmail', 'terms', 'expiresInHours'] });
    const by = Object.fromEntries(buildOf(p).resources.tools.map((t: any) => [t.logicalId, t.tool]));
    expect(by.List.toolConfig).toEqual({ toolType: 'AUTESSA_PAYMENTS_LIST_METHODS', config: { connectorId: '@@{connectorId}', customerId: '@@{customerId}' } });
    expect(by.Revoke.toolConfig.toolType).toBe('AUTESSA_PAYMENTS_REVOKE_METHOD');
    expect(Object.keys(by.Revoke.arguments)).toEqual(['connectorId', 'customerId', 'methodId']);
    expect(by.Charge.toolConfig.toolType).toBe('AUTESSA_PAYMENTS_CHARGE_SAVED_METHOD');
    expect(by.Charge.toolConfig.config.connectorId).toBe('V1StGXR8Z5');
    expect(by.Charge.arguments.connectorId).toBeUndefined();
    expect(by.Charge.arguments.amountCents).toEqual({ description: 'amountCents', isRequired: true, argumentSchema: { type: 'integer' } });
    expect(by.Charge.arguments.description.isRequired).toBe(false);
    expect(by.Charge.description).toBe('Charges one bill');
    expect(by.Link.toolConfig.toolType).toBe('AUTESSA_PAYMENTS_SAVE_METHOD_LINK');
    expect(Object.keys(by.Link.arguments)).toEqual(['connectorId', 'customerEmail', 'terms', 'expiresInHours']);
    expect(by.Link.arguments.expiresInHours.argumentSchema.type).toBe('integer');
  });

  it('refuses a setting the tool does not have, and a link for nobody', () => {
    const p = new Project({ name: 'pay' });
    expect(() => listMethodsTool(p, 'A', { inputs: ['amountCents'] })).toThrow(/not a AUTESSA_PAYMENTS_LIST_METHODS setting/);
    expect(() => saveMethodLinkTool(p, 'B')).toThrow(/customerId or customerEmail/);
  });
});

describe('offline checks', () => {
  const base = (): any => ({
    schemaVersion: 2,
    resources: {
      tables: [{ logicalId: 'T', schema: { tableName: 'T', columnDefinitions: [{ columnName: 'a', columnType: 'SHORT_TEXT' }, { columnName: 'b', columnType: 'SHORT_TEXT' }] } }],
      tools: [{ logicalId: 'X', source: { path: 'x.as', hash: 'h' } }],
      appKeys: [{ logicalId: 'K', secretName: 'k-secret', allowedHosts: ['h'], boundTools: ['X'], scopes: [{ ref: 'T', operations: ['READ'] }] }],
    },
  });
  const check = (m: any, source = 'response.setResponse("1");') => checkManifest({ manifest: m, sources: { h: source }, localSecrets: [], parse: () => '' });
  const codes = (m: any, source?: string) => check(m, source).errors.map((e) => e.code);

  it('a Secret an app key seals needs no SecretRef, by name or by logicalId', () => {
    expect(codes(base(), 'secrets.ref("k-secret"); response.setResponse("1");')).toEqual([]);
    expect(codes(base(), 'const a = "{{secret:K}}"; response.setResponse(a);')).toEqual([]);
    expect(codes(base(), 'secrets.ref("other"); response.setResponse("1");')).toContain('MISSING_SECRET');
  });

  it('an app key names real things', () => {
    const tool = base();
    tool.resources.appKeys[0].boundTools = ['T'];
    expect(codes(tool)).toContain('BAD_REFERENCE');
    const scope = base();
    scope.resources.appKeys[0].scopes = [{ ref: 'Ghost', operations: ['READ'] }];
    expect(codes(scope)).toContain('BAD_REFERENCE');
    const ops = base();
    ops.resources.appKeys[0].scopes = [{ ref: 'T' }];
    expect(codes(ops)).toContain('BAD_APP_KEY');
    const value = base();
    value.resources.appKeys[0].value = 'k';
    expect(codes(value)).toContain('BAD_APP_KEY');
    const clash = base();
    clash.resources.secretRefs = [{ logicalId: 'S', name: 'k-secret' }];
    expect(codes(clash)).toContain('BAD_APP_KEY');
  });

  it('unique and multi-column indexes pass, and every column must exist', () => {
    const m = base();
    m.resources.tables[0].schema.indexes = [{ columns: ['a'], unique: true }, { columns: ['a', 'b'] }];
    expect(codes(m)).toEqual([]);
    m.resources.tables[0].schema.indexes = [{ columns: ['a', 'ghost'], unique: true }];
    expect(codes(m)).toContain('BAD_INDEX');
    m.resources.tables[0].schema.indexes = [{ columns: ['a', 'a'] }];
    expect(codes(m)).toContain('BAD_INDEX');
    m.resources.tables[0].schema.indexes = [{ columns: [] }];
    expect(codes(m)).toContain('BAD_INDEX');
  });

  it('a gate checks its verifier', () => {
    const m = base();
    m.resources.tools.push({ logicalId: 'Y', tool: { toolConfig: { toolType: 'API_CALL', config: {} }, authGate: { status: 'ON', methods: ['APP_RECORD'], verifierToolId: 'Ghost', verifyFields: [{ name: 'a', prompt: 'b' }] } } });
    expect(codes(m)).toContain('BAD_REFERENCE');
    m.resources.tools[1].tool.authGate = { status: 'ON', methods: ['APP_RECORD'], verifierToolId: 'X' };
    expect(codes(m)).toContain('BAD_GATE');
    m.resources.tools[1].tool.authGate = { status: 'ON', methods: ['APP_RECORD'], verifierToolId: 'X', verifyFields: [{ name: 'a', prompt: 'b' }] };
    expect(codes(m)).toEqual([]);
  });
});

describe('the stage sets the tool limit', () => {
  function project(stagesYaml: string, tools = 3): string {
    const d = mkdtempSync(join(tmpdir(), 'autessa-limits-'));
    const list = Array.from({ length: tools }, (_, i) => `    - { logicalId: T${i}, tool: { name: T${i}, toolConfig: { toolType: API_CALL, config: {} } } }`).join('\n');
    writeFileSync(join(d, 'autessa.yaml'), `schemaVersion: 2\nresources:\n  tools:\n${list}\n`);
    writeFileSync(join(d, 'autessa.stages.yaml'), stagesYaml);
    return d;
  }
  const codes = async (d: string, stage: string, maxTools?: number) =>
    (await beforeDeploy({ projectDir: d, stage, ...(maxTools ? { maxTools } : {}) })).errors.map((e) => e.code);

  it('a raised limit passes, and over it fails, with no flag to skip anything', async () => {
    const d = project('stages:\n  - { name: big, tenant: t1, limits: { maxTools: 300 } }\n  - { name: small, tenant: t2, limits: { maxTools: 200 } }\n  - { name: plain, tenant: t3 }\n', 250);
    try {
      expect(await codes(d, 'big')).not.toContain('TOOL_LIMIT');
      expect(await codes(d, 'small')).toContain('TOOL_LIMIT');
      expect(await codes(d, 'plain')).toContain('TOOL_LIMIT');
      expect(await codes(d, 'plain', 300)).not.toContain('TOOL_LIMIT');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('a fanout group has one too, and each target carries it', () => {
    const d = project('fanout:\n  - { name: customers, tenants: [a, b], limits: { maxTools: 300 } }\n', 250);
    try {
      expect(resolveTargets(loadStages(d), { fanout: 'customers' }).map((t) => t.maxTools)).toEqual([300, 300]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('refuses a limit that is not a number', () => {
    const d = project('stages:\n  - { name: a, tenant: t, limits: { maxTools: lots } }\n');
    try {
      expect(() => loadStages(d)).toThrow(/limits.maxTools/);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('the app kit in autessa-cdk dev', () => {
  const kit = JSON.parse(readFileSync(KIT, 'utf8')) as Record<string, string>;

  it('keeps every kit file, pointed at the local server, with local sign-in', () => {
    const lib = devLibrary(kit);
    expect(Object.keys(lib).sort()).toEqual(Object.keys(kit).sort());
    expect(lib['services/_poweruserClient.ts']).toContain("const AUTESSA_BASE_URL = '';");
    expect(Object.values(lib).join('\n')).not.toContain('{{AUTESSA_BASE_URL}}');
    expect(lib['services/auth.ts']).toContain('Written by autessa-cdk dev');
    expect(lib['services/auth.ts']).toContain('export interface TemporaryCredential');
    expect(lib['services/auth.ts']).toContain('export interface AppBilling');
    expect(lib['services/auth.ts']).toContain('getPoweruserCredential');
  });

  // The platform writes the kit with only the API base URL filled in; `autessa-cdk dev`
  // writes its own services/auth.ts. An app's tsc sees one or the other, so both must typecheck.
  const published = Object.fromEntries(
    Object.entries(kit).map(([rel, text]) => [rel, text.split('{{AUTESSA_BASE_URL}}').join('https://api.autessa.com')]),
  );
  it.each([
    ['autessa-cdk dev writes it', () => devLibrary(kit)],
    ['the platform publishes it', () => published],
  ])('typechecks under strict TypeScript, as the app tsc would see it when %s', (_, library) => {
    const d = mkdtempSync(join(tmpdir(), 'autessa-kit-tsc-'));
    try {
      // Laid out as an app: the kit in src/autessa, the app's own autessa.config.json at its root.
      const lib = join(d, 'src', 'autessa');
      for (const [rel, text] of Object.entries(library())) {
        mkdirSync(join(lib, rel, '..'), { recursive: true });
        writeFileSync(join(lib, rel), text);
      }
      writeFileSync(join(d, 'autessa.config.json'), '{}');
      // The same settings a Vite React app uses (autessa-cdk-sample's apps).
      const react = join(__dirname, '..', '..', '..', 'node_modules', '@types', 'react');
      const program = ts.createProgram(
        Object.keys(kit).map((rel) => join(lib, rel)),
        {
          target: ts.ScriptTarget.ES2020,
          lib: ['lib.es2020.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          jsx: ts.JsxEmit.ReactJSX,
          strict: true,
          skipLibCheck: true,
          isolatedModules: true,
          resolveJsonModule: true,
          noEmit: true,
          types: [],
          paths: { react: [join(react, 'index.d.ts')], 'react/*': [join(react, '*')] },
        },
      );
      const errors = ts
        .getPreEmitDiagnostics(program)
        .map((e) => `${e.file ? e.file.fileName.slice(lib.length + 1) : ''}: ${ts.flattenDiagnosticMessageText(e.messageText, ' ')}`);
      expect(errors).toEqual([]);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  function app(): string {
    const d = mkdtempSync(join(tmpdir(), 'autessa-kit-'));
    writeFileSync(join(d, 'autessa.yaml'), 'schemaVersion: 2\nresources: {}\napps:\n  - { logicalId: Portal, name: Portal, dir: web, outDir: out }\n');
    mkdirSync(join(d, 'web', 'src'), { recursive: true });
    mkdirSync(join(d, 'web', 'out'));
    writeFileSync(join(d, 'web', 'package.json'), '{"name":"web"}');
    writeFileSync(join(d, 'web', 'out', 'index.html'), '<html><head></head><body>ok</body></html>');
    return d;
  }

  it('writes the kit, refreshes its own copy, and leaves a real library alone', async () => {
    const d = app();
    const library = join(d, 'web', 'src', 'autessa');
    const serve = async (port: number) => (await startDev({ projectDir: d, port, skipBuild: true, env: {} })).close();
    try {
      await serve(5481);
      expect(readFileSync(join(library, 'services', '_poweruserClient.ts'), 'utf8')).toContain('poweruserPost');
      expect(existsSync(join(library, 'components', 'AgentChat.tsx'))).toBe(true);
      writeFileSync(join(library, 'services', 'stale.ts'), '');
      await serve(5482);
      expect(existsSync(join(library, 'services', 'stale.ts'))).toBe(false);
      rmSync(library, { recursive: true });
      mkdirSync(join(library, 'services'), { recursive: true });
      writeFileSync(join(library, 'services', 'index.ts'), '// The real one');
      await serve(5483);
      expect(readFileSync(join(library, 'services', 'index.ts'), 'utf8')).toBe('// The real one');
      expect(existsSync(join(library, 'services', 'tool.ts'))).toBe(false);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('answers the kit\'s own calls: tools with a query string, agents, and poweruser calls a seed can stub', async () => {
    const d = app();
    writeFileSync(join(d, 'autessa.dev.ts'), "export default (h: any) => { h.sdk('poweruser.tools.update', { updated: true }); };\n");
    const server = await startDev({ projectDir: d, port: 5484, skipBuild: true, env: {} });
    try {
      const base = server.apps[0]!.url;
      const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) }));
      expect(await (await post('autessa_poweruser/tools/update', { toolId: 'x' })).json()).toEqual({ updated: true });
      expect(await (await post('autessa_poweruser/tools/publish', { toolId: 'x' })).json()).toEqual({});
      expect(await (await post('clients/agents/execute-create?resourceId=a', { agentId: 'a' })).json()).toEqual({ conversationId: 'local-conversation' });
      expect((await post('clients/tool/execute?resourceId=nope', { toolId: 'nope' })).status).toBe(200);
    } finally {
      await server.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});
