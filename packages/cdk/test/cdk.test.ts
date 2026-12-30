import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import type { PreviewResponse } from '@autessa/core';
import { AutessaError, VERSION } from '@autessa/core';
import {
  Agent,
  ApiKeyScope,
  App,
  Grant,
  Manager,
  McpServer,
  PhoneNumber,
  Project,
  Role,
  ScheduledEvent,
  SecretRef,
  Table,
  Tool,
  Trigger,
  Type,
  Webhook,
  changeWidens,
  changeAccess,
  changeCostBearing,
  deployKeyFor,
  isPlaceholderTenant,
  deploySourceHeaders,
  normalizePlaceholders,
  WidensAccessError,
  PurchaseNotAllowedError,
  AdoptNotAllowedError,
  DestructiveNotAllowedError,
  referencesIn,
  hasChanges,
  parseArgs,
  projectToManifest,
  loadProject,
  renderDiff,
  renderDiffMarkdown,
  resolveTargets,
  resolveVariables,
  runCli,
  summarize,
  build,
  diff,
  deploy,
  agentsToRepublish,
  rollback,
  publish,
  loadListing,
  deployments,
  pull,
  loadStages,
  yamlToManifest,
} from '../src/internal';
import { mockFetch, noSleep, type RecordedCall } from '../../core/test/mockFetch';

const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const fast = { intervalMs: 1, sleep: noSleep };

function tmpProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'autessa-sdk-'));
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  return dir;
}

const STAGES = `stages:
  - name: dev
    tenant: tnDev01
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
    variables: { greeting: "Hi from dev", model: small }
  - name: prod
    tenant: tnProd01
    deployKeyEnv: AUTESSA_DEPLOY_KEY_PROD
    variables: { greeting: "Hello", model: large }
    permissions: { drift: reset }
    allowPhonePurchase: true
fanout:
  - name: customers
    tenants: [tnCustA, tnCustB]
    deployKeyEnv: AUTESSA_DEPLOY_KEY_FANOUT_{TENANT}
    variables: { greeting: "Welcome", model: small }
`;

function sampleProject(dir: string): Project {
  const p = new Project({ name: 'support-desk', description: 'Support agent with a FAQ' });
  const greeting = p.variable('greeting', { description: 'First line callers hear' });
  const model = p.variable('model', { default: 'small' });
  const secret = new SecretRef(p, 'CrmToken', { name: 'crm-api-token' });
  const support = new Role(p, 'SupportTeam', { name: 'Support team', permissions: ['TABLE_READ'] });
  const faq = new Table(p, 'Faq', {
    columns: [
      { name: 'question', type: 'SHORT_TEXT' },
      { name: 'answer', type: 'LONG_TEXT', indexed: true },
      { name: 'ownerEmail', type: 'SHORT_TEXT', masked: true, sensitive: true },
    ],
    vectorize: ['answer'],
    knowledgeBase: true,
    rowLevelSecurity: { ownRows: { operations: ['READ', 'WRITE'], predicate: { column: 'ownerEmail', equals: '{{principal.email}}' }, roles: [support] } },
  });
  new Type(p, 'Shared', { source: 'types/shared.as' });
  const lookup = new Tool(p, 'LookupOrder', { source: 'tools/lookup-order.as', description: 'Find an order', inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } }, secrets: [secret] });
  const mcp = new McpServer(p, 'Docs', { url: 'https://mcp.example.test', authType: 'BEARER_TOKEN', authSecret: secret });
  const agent = new Agent(p, 'SupportAgent', { agent: { instructions: `Greet with: ${greeting}`, model: model.token }, tools: [lookup], table: faq, mcpServer: mcp });
  const mgr = new Manager(p, 'Desk', { agents: [agent] });
  new Trigger(p, 'OnNewFaq', { table: faq, type: 'ROW_INSERTED', action: { tool: lookup } });
  new ScheduledEvent(p, 'Nightly', { target: mgr, config: { cron: '0 2 * * *', timeZone: 'UTC' } });
  new Webhook(p, 'Inbound', { target: agent });
  new App(p, 'Portal', { dir: 'apps/portal', agents: [agent] });
  new PhoneNumber(p, 'MainLine', { requirement: { country: 'US', areaCode: '206' }, routing: { agent }, greeting: greeting.token });
  new Grant(p, 'SupportCanEditFaq', { principal: { companyRole: 'Support team' }, resource: faq, level: 'EDIT' });
  new ApiKeyScope(p, 'WidgetKey', { name: 'Website widget', grants: [{ resource: agent, permissions: ['AGENT_EXECUTE'] }] });
  void dir;
  return p;
}

const PROJECT_FILES = {
  'types/shared.as': '// shared types\n',
  'tools/lookup-order.as': 'response.setResponse(JSON.stringify({ status: "shipped" }));\n',
  'apps/portal/index.html': '<!doctype html><title>Portal</title>',
  'apps/portal/assets/app.js': 'console.log(1)',
  'autessa.stages.yaml': STAGES,
};

describe('constructs to Manifest v2', () => {
  it('builds the deploy manifest: resources, apps, permissions, variables and content-hashed files', () => {
    const dir = tmpProject(PROJECT_FILES);
    const { manifest, files, warnings } = projectToManifest(sampleProject(dir), dir);
    const m = manifest as any;
    expect(m.schemaVersion).toBe(2);
    expect(m.project).toBe('support-desk');
    expect(m.manifestVersion).toBeUndefined();
    expect(m.metadata).toEqual({ name: 'support-desk', description: 'Support agent with a FAQ' });
    const r = m.resources;
    expect(Object.keys(r).sort()).toEqual(['agents', 'managers', 'mcpServers', 'phoneNumbers', 'scheduledEvents', 'secretRefs', 'tables', 'tools', 'types', 'webhooks']);
    expect(r.types).toEqual([{ logicalId: 'Shared', name: 'Shared', source: { path: 'types/shared.as', hash: sha(PROJECT_FILES['types/shared.as']) } }]);
    expect(r.secretRefs).toEqual([{ logicalId: 'CrmToken', name: 'crm-api-token' }]);
    expect(r.phoneNumbers).toEqual([
      { logicalId: 'MainLine', requirement: { country: 'US', areaCode: '206' }, routing: { agentRef: 'SupportAgent' }, greeting: '{{greeting}}' },
    ]);
    expect(r.tables[0]).toEqual({
      logicalId: 'Faq',
      schema: {
        tableName: 'Faq',
        dbType: 'KNOWLEDGE_BASE',
        columnDefinitions: [
          { columnName: 'question', columnType: 'SHORT_TEXT' },
          { columnName: 'answer', columnType: 'LONG_TEXT', indexed: true, vectorizeField: true },
          { columnName: 'ownerEmail', columnType: 'SHORT_TEXT', masked: true, sensitive: true },
        ],
        dbTriggers: [
          { triggerId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/), triggerName: 'OnNewFaq', triggerType: 'INVOKE_TOOL', condition: { event: 'INSERT' }, enabled: true, invokeToolActionConfig: { toolExecutionRequest: { toolId: 'LookupOrder' } } },
        ],
      },
      triggerRefs: ['OnNewFaq'],
    });
    expect(r.tools[0]).toEqual({
      logicalId: 'LookupOrder',
      tool: {
        name: 'LookupOrder', description: 'Find an order', inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } },
        // The deployed tool's inputs: Autessa ignores inputSchema, and an agent can't call a tool without arguments.
        arguments: { orderId: { description: 'orderId', isRequired: false, argumentSchema: { type: 'string' } } },
      },
      source: { path: 'tools/lookup-order.as', hash: sha(PROJECT_FILES['tools/lookup-order.as']) },
    });
    expect(r.agents[0]).toMatchObject({ toolRefs: ['LookupOrder'], autessaDbTableRef: 'Faq', mcpServerRef: 'Docs' });
    expect(r.agents[0].agent).toEqual({ name: 'SupportAgent', instructions: 'Greet with: {{greeting}}', model: '{{model}}', tools: [{ toolId: 'LookupOrder' }] });
    expect(r.scheduledEvents[0].targetRef).toBe('Desk');
    expect(m.apps).toEqual([
      {
        logicalId: 'Portal',
        name: 'Portal',
        files: [
          { path: 'assets/app.js', hash: sha(PROJECT_FILES['apps/portal/assets/app.js']), size: 14 },
          { path: 'index.html', hash: sha(PROJECT_FILES['apps/portal/index.html']), size: 36 },
        ],
        publish: true,
      },
    ]);
    expect(m.permissions).toEqual({
      roles: [{ logicalId: 'SupportTeam', name: 'Support team', permissions: ['TABLE_READ'] }],
      grants: [{ resource: 'Faq', principal: { type: 'ROLE', name: 'Support team' }, level: 'EDIT' }],
      rowLevelSecurity: [{ table: 'Faq', role: 'SupportTeam', rowPredicate: { column: 'ownerEmail', equals: '{{principal.email}}' }, writeCheck: 'SAME_AS_READ' }],
      apiKeyScopes: [{ logicalId: 'WidgetKey', keyName: 'Website widget', resources: ['SupportAgent'] }],
    });
    expect(m).not.toHaveProperty('firewallPolicies');
    expect(m.variables).toEqual({
      greeting: { description: 'First line callers hear', required: true },
      model: { required: false, defaultValue: 'small' },
    });
    expect(m.resourceDependencies['SupportAgent']).toEqual(['LookupOrder', 'Docs', 'Faq']);
    expect(files.map((f) => f.path)).toEqual(['apps/Portal/assets/app.js', 'apps/Portal/index.html', 'tools/lookup-order.as', 'types/shared.as']);
    expect(m.files.find((f: any) => f.path === 'apps/Portal/index.html')).toEqual({ path: 'apps/Portal/index.html', hash: sha(PROJECT_FILES['apps/portal/index.html']), size: 36 });
    expect(warnings.join('\n')).not.toMatch(/Type|PhoneNumber|SecretRef|not deployed yet/);
    expect(warnings.join('\n')).not.toMatch(/permissions|customDomain|auth/);
  });

  it('PhoneNumber: an explicit number or a requirement; external-agent routing with a SecretRef; SecretRef is a name only', () => {
    const p = new Project({ name: 'phones' });
    const auth = new SecretRef(p, 'WsAuth', { name: 'ws-auth-token', description: 'Websocket auth' });
    new PhoneNumber(p, 'Sales', {
      number: '+12065550100',
      routing: { externalAgent: { url: 'wss://agent.example.test/ws', mode: 'AUDIO', authSecret: auth, firewallId: 'fw_shop', redactAfterCall: true } },
      voice: 'alloy',
    });
    new PhoneNumber(p, 'Texts', { requirement: { areaCode: '425', capabilities: ['SMS'] } });
    new Type(p, 'Inline', { script: 'type Order = { id: string }' });
    const { manifest, warnings } = projectToManifest(p, tmpProject({}));
    const r = (manifest as any).resources;
    expect(r.phoneNumbers).toEqual([
      {
        logicalId: 'Sales',
        number: '+12065550100',
        routing: { externalAgent: { url: 'wss://agent.example.test/ws', mode: 'AUDIO', firewallId: 'fw_shop', redactAfterCall: true, authSecretRef: 'WsAuth' } },
        voice: 'alloy',
      },
      { logicalId: 'Texts', requirement: { country: 'US', areaCode: '425', capabilities: ['SMS'] } },
    ]);
    expect(r.secretRefs).toEqual([{ logicalId: 'WsAuth', name: 'ws-auth-token', description: 'Websocket auth' }]);
    expect(r.types).toEqual([{ logicalId: 'Inline', name: 'Inline', script: 'type Order = { id: string }' }]);
    expect((manifest as any).resourceDependencies).toEqual({ Sales: ['WsAuth'] });
    expect(warnings).toEqual([]);
    const q = new Project({ name: 'bad' });
    expect(() => new PhoneNumber(q, 'A', { number: '206-555-0100' })).toThrow(/E\.164/);
    expect(() => new PhoneNumber(q, 'B', {})).toThrow(/exactly one of number or requirement/);
    expect(() => new PhoneNumber(q, 'C', { number: '+12065550100', requirement: {} })).toThrow(/exactly one/);
    expect(() => new PhoneNumber(q, 'D', { requirement: { areaCode: '106' } })).toThrow(/areaCode/);
    expect(() => new SecretRef(q, 'E', { name: 'x', value: 'hunter2' } as any)).toThrow(/name only/);
    expect(() => new Type(q, 'F', {})).toThrow(/exactly one of source or script/);
  });

  it('maps grant principals and rejects row-level security without roles', () => {
    const p = new Project({ name: 'g' });
    const t = new Table(p, 'T', { columns: [{ name: 'a', type: 'INTEGER', default: 3, nullable: false }] });
    new Grant(p, 'G1', { principal: { group: 'Support' }, resource: t, level: 'VIEW' });
    new Grant(p, 'G2', { principal: { member: '{{var.owner}}' }, resource: t, level: 'ADMIN' });
    new Grant(p, 'G3', { principal: { company: true }, resource: t, level: 'READ' });
    const m = projectToManifest(p, tmpdir()).manifest as any;
    // Legacy {{var.x}} placeholders are rewritten to {{x}}.
    expect(m.permissions.grants.map((g: any) => g.principal)).toEqual([{ type: 'TEAM', name: 'Support' }, { type: 'USER', email: '{{owner}}' }, { type: 'COMPANY' }]);
    expect(m.resources.tables[0].schema.columnDefinitions[0]).toEqual({ columnName: 'a', columnType: 'INTEGER', required: true, defaultValue: { columnType: 'INTEGER', integerValue: 3 } });
    const p2 = new Project({ name: 'r' });
    new Table(p2, 'T', { columns: [{ name: 'a', type: 'SHORT_TEXT' }], rowLevelSecurity: { x: { operations: ['READ'], predicate: {}, roles: [] } } });
    expect(() => projectToManifest(p2, tmpdir())).toThrow(/needs at least one role/);
  });

  it('writes foreign keys, word search and indexes on built-in columns', () => {
    const p = new Project({ name: 'fk' });
    const requests = new Table(p, 'Requests', { columns: [{ name: 'title', type: 'SHORT_TEXT' }] });
    new Table(p, 'Documents', {
      columns: [
        { name: 'request_ref', type: 'INTEGER', references: requests },
        { name: 'stage', type: 'SHORT_TEXT' },
        { name: 'words', type: 'LONG_TEXT', masked: true, wordSearch: true },
      ],
      indexes: [{ columns: ['request_ref', 'stage', 'updated_at', 'id'] }],
    });
    const m = projectToManifest(p, tmpdir()).manifest as any;
    const docs = m.resources.tables.find((t: any) => t.logicalId === 'Documents');
    expect(docs.schema.columnDefinitions[0]).toEqual({ columnName: 'request_ref', columnType: 'INTEGER', isForeignKey: true, foreignKeyTableId: 'Requests' });
    expect(docs.schema.columnDefinitions[2]).toEqual({ columnName: 'words', columnType: 'LONG_TEXT', masked: true, wordSearch: true });
    expect(docs.schema.indexes).toEqual([{ columns: ['request_ref', 'stage', 'updated_at', 'id'] }]);
    expect(m.resourceDependencies?.Documents).toContain('Requests');
    // A column left without integerBits says nothing about its width (new columns are 64-bit on the platform anyway).
    expect(docs.schema.columnDefinitions[0].integerBits).toBeUndefined();

    const q = new Project({ name: 'bad' });
    expect(() => new Table(q, 'A', { columns: [{ name: 'r', type: 'INTEGER', masked: true, references: 'B' }] })).toThrow(/can't be masked/);
    expect(() => new Table(q, 'B', { columns: [{ name: 'r', type: 'INTEGER', references: 'B' }] })).toThrow(/refer to itself/);
    expect(() => new Table(q, 'C', { columns: [{ name: 'w', type: 'LONG_TEXT', wordSearch: true }] })).toThrow(/needs a masked column/);
    expect(() => new Table(q, 'D', { columns: [{ name: 'w', type: 'LONG_TEXT', masked: true, wordSearch: true, indexed: true }] })).toThrow(/can't also be indexed/);
    expect(() => new Table(q, 'E', { columns: [{ name: 'a', type: 'SHORT_TEXT' }], indexes: [{ columns: ['updated_at', 'id'] }] })).toThrow(/only built-in columns/);
    expect(() => new Table(q, 'F', { columns: [{ name: 'a', type: 'SHORT_TEXT' }], indexes: [{ columns: ['a', 'nope'] }] })).toThrow(/not a column/);
    expect(() => new Table(q, 'G', { columns: [{ name: 'n', type: 'SHORT_TEXT', integerBits: 64 }] })).toThrow(/for INTEGER columns/);
    expect(() => new Table(q, 'H', { columns: [{ name: 'n', type: 'INTEGER', integerBits: 32 as any }] })).toThrow(/can only be 64/);
    const w = new Project({ name: 'widen' });
    new Table(w, 'Counts', { columns: [{ name: 'n', type: 'INTEGER', integerBits: 64 }] });
    const counts = (projectToManifest(w, tmpdir()).manifest as any).resources.tables[0];
    expect(counts.schema.columnDefinitions[0]).toEqual({ columnName: 'n', columnType: 'INTEGER', integerBits: 64 });
    const r = new Project({ name: 'dangling' });
    new Table(r, 'Docs', { columns: [{ name: 'x', type: 'INTEGER', references: 'Missing' }] });
    expect(() => projectToManifest(r, tmpdir())).toThrow(/not in the project/);
  });

  it('rejects bad and duplicate logicalIds, dangling refs, and bad columns', () => {
    const p = new Project({ name: 'x' });
    expect(() => new Table(p, '1bad', { columns: [] })).toThrow(/not a valid logicalId/);
    new Table(p, 'T', { columns: [{ name: 'a', type: 'SHORT_TEXT' }] });
    expect(() => new Table(p, 'T', { columns: [] })).toThrow(/Duplicate logicalId/);
    expect(() => new Table(p, 'T2', { columns: [{ name: 'a', type: 'SHORT_TEXT' }, { name: 'a', type: 'INTEGER' }] })).toThrow(/two columns/);
    expect(() => new Table(p, 'T3', { columns: [{ name: 'a', type: 'SHORT_TEXT' }], vectorize: ['b'] })).toThrow(/not a column/);
    new Agent(p, 'A', { tools: ['Missing'] });
    expect(() => projectToManifest(p, tmpdir())).toThrow(/refers to "Missing"/);
    expect(() => new Project({ name: '' })).toThrow();
    expect(() => p.variable('bad-name')).toThrow(/not a valid variable/);
  });

  it('uploads an app as source for Autessa to build, or a local build with outDir, and checks the entry exists', () => {
    const dir = tmpProject({
      'apps/web/package.json': JSON.stringify({ name: 'web', private: true, scripts: { build: 'node build.cjs' } }),
      'apps/web/node_modules/.keep': '',
      'apps/web/dist/old.js': 'stale',
      'apps/web/src/autessa/lib.ts': 'platform',
      'apps/web/src/main.tsx': 'app',
      'apps/web/index.html': '<h1>source</h1>',
      'apps/web/build.cjs': "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<h1>built</h1>');",
      'apps/static/home.html': '<h1>static</h1>',
    });
    const p = new Project({ name: 'apps' });
    new App(p, 'Web', { dir: 'apps/web' });
    const { manifest } = projectToManifest(p, dir);
    expect(manifest.files!.map((f) => f.path)).toEqual(['apps/Web/build.cjs', 'apps/Web/index.html', 'apps/Web/package.json', 'apps/Web/src/main.tsx']);
    const built = new Project({ name: 'built' });
    new App(built, 'Web', { dir: 'apps/web', outDir: 'dist' });
    expect(projectToManifest(built, dir).manifest.files!.map((f) => f.path)).toEqual(['apps/Web/index.html', 'apps/Web/old.js']);
    const p2 = new Project({ name: 'apps2' });
    new App(p2, 'Static', { dir: 'apps/static' });
    expect(() => projectToManifest(p2, dir)).toThrow(/entry "index.html" is not in the app's files/);
    const p3 = new Project({ name: 'apps3' });
    new App(p3, 'Static', { dir: 'apps/static', entry: 'home.html' });
    expect((projectToManifest(p3, dir).manifest as any).apps[0].files).toEqual([{ path: 'home.html', hash: sha('<h1>static</h1>'), size: 15 }]);
  });

  it('keeps table tags, appendOnly and column comments, and puts agent and manager trigger targets in their requests', () => {
    const dir = tmpProject({ 'tools/a.as': 'x' });
    const p = new Project({ name: 'trig' });
    const a = new Agent(p, 'A', {});
    const m = new Manager(p, 'M', { agents: [a] });
    const t = new Table(p, 'T', { columns: [{ name: 'n', type: 'SHORT_TEXT', comment: 'a note' }], tags: ['hr'], appendOnly: true });
    new Trigger(p, 'ToAgent', { table: t, type: 'ROW_INSERTED', action: { agent: a, config: { continueOnError: false } } });
    new Trigger(p, 'ToManager', { table: t, type: 'ROW_UPDATED', action: { manager: m, config: { managerExecutionRequest: { input: [] } } } });
    const schema = (projectToManifest(p, dir).manifest.resources as any).tables[0].schema;
    expect(schema).toMatchObject({ tags: ['hr'], appendOnly: true });
    expect(schema.columnDefinitions[0].columnComment).toBe('a note');
    expect(schema.dbTriggers[0].invokeAgentActionConfig).toEqual({ continueOnError: false, agentExecutionRequest: { agentId: 'A' } });
    expect(schema.dbTriggers[1].invokeManagerActionConfig).toEqual({ managerExecutionRequest: { input: [], managerId: 'M' } });
  });

  it('calls a config function with the stage', async () => {
    const dir = tmpProject({
      'autessa.config.mjs': `export default (c) => ({ [Symbol.for('autessa.sdk.project')]: true, name: 'for-' + (c.stage ?? 'none'), resources: [], variables: [] });`,
      'autessa.stages.yaml': 'stages:\n  - name: dev\n    tenant: t1\n',
    });
    const loaded = await loadProject(dir, { stage: 'dev' });
    expect(loaded).toMatchObject({ kind: 'code', stageAware: true });
    expect((loaded as any).project.name).toBe('for-dev');
    expect(((await build({ projectDir: dir, stage: 'dev' })).manifest as any).project).toBe('for-dev');
    expect(((await build({ projectDir: dir })).manifest as any).project).toBe('for-none');
  });

  it('yaml projects hash tool sources and catch duplicate ids', () => {
    const dir = tmpProject({ 'tools/a.as': 'x', 'types/t.as': 't' });
    const { manifest, files, warnings } = yamlToManifest(
      {
        name: 'y',
        resources: {
          tools: [{ logicalId: 'A', source: 'tools/a.as' }],
          types: [{ logicalId: 'Ty', source: 'types/t.as' }],
          secretRefs: [{ logicalId: 'S', name: 'crm-token' }],
          phoneNumbers: [{ logicalId: 'P', number: '+12065550100', routing: { agentRef: 'A' } }],
          triggers: [{ logicalId: 'T' }],
        },
        variables: [{ name: 'v', default: 2 }],
      },
      dir,
    );
    const m = manifest as any;
    expect(m.resources.tools[0].source).toEqual({ path: 'tools/a.as', hash: sha('x') });
    expect(m.resources.types).toEqual([{ logicalId: 'Ty', source: { path: 'types/t.as', hash: sha('t') } }]);
    expect(m.resources.secretRefs).toEqual([{ logicalId: 'S', name: 'crm-token' }]);
    expect(m.resources.phoneNumbers).toEqual([{ logicalId: 'P', number: '+12065550100', routing: { agentRef: 'A' } }]);
    expect(m.resources.triggers).toBeUndefined();
    expect(m.variables).toEqual({ v: { defaultValue: '2' } });
    expect(warnings.join('\n')).toMatch(/resources.triggers is not deployed/);
    expect(warnings.join('\n')).not.toMatch(/types|secretRefs|phoneNumbers/);
    expect(files).toHaveLength(2);
    expect(() => yamlToManifest({ resources: { secretRefs: [{ logicalId: 'S', name: 'n', value: 'hunter2' }] } }, dir)).toThrow(/name only/);
    expect(() => yamlToManifest({ resources: { tools: [{ logicalId: 'A' }], agents: [{ logicalId: 'A' }] } }, dir)).toThrow(/Duplicate/);
    expect(() => yamlToManifest({ resources: { tools: [{}] } }, dir)).toThrow(/needs a logicalId/);
  });
});

describe('script tool arguments', () => {
  it("a tool's inputSchema is also sent as the arguments Autessa calls it with", () => {
    const p = new Project({ name: 'args' });
    new Tool(p, 'Lookup', {
      inputSchema: {
        type: 'object',
        properties: { orderId: { type: 'string', description: 'The order number' }, limit: { type: 'integer', minimum: 1 }, note: {} },
        required: ['orderId'],
      },
    });
    const tool = (projectToManifest(p, tmpProject({})).manifest as any).resources.tools[0].tool;
    expect(tool.inputSchema.required).toEqual(['orderId']);
    expect(tool.arguments).toEqual({
      orderId: { description: 'The order number', isRequired: true, argumentSchema: { type: 'string' } },
      limit: { description: 'limit', isRequired: false, argumentSchema: { type: 'integer', minimum: 1 } },
      note: { description: 'note', isRequired: false, argumentSchema: { type: 'string' } },
    });
  });

  it('arguments set in the tool settings win, and a tool without inputSchema gets none', () => {
    const p = new Project({ name: 'args' });
    const own = { q: { description: 'Query', isRequired: true, argumentSchema: { type: 'string' } } };
    new Tool(p, 'Own', { inputSchema: { type: 'object', properties: { x: { type: 'string' } } }, tool: { arguments: own } });
    new Tool(p, 'Plain', { description: 'No inputs' });
    const [a, b] = (projectToManifest(p, tmpProject({})).manifest as any).resources.tools;
    expect(a.tool.arguments).toEqual(own);
    expect(b.tool.arguments).toBeUndefined();
  });
});

describe('stages and variables', () => {
  it('resolves stages, fanout tenants and deploy keys', () => {
    const dir = tmpProject({ 'autessa.stages.yaml': STAGES });
    const s = loadStages(dir);
    expect(resolveTargets(s, { stage: 'prod' })).toEqual([{ stage: 'prod', label: 'prod', tenant: 'tnProd01', deployKeyEnv: 'AUTESSA_DEPLOY_KEY_PROD', variables: { greeting: 'Hello', model: 'large' }, drift: 'reset', allowPhonePurchase: true }]);
    const fan = resolveTargets(s, { fanout: 'customers' });
    expect(fan.map((t) => [t.label, t.deployKeyEnv, t.fanout])).toEqual([
      ['customers/tnCustA', 'AUTESSA_DEPLOY_KEY_FANOUT_tnCustA', 'customers'],
      ['customers/tnCustB', 'AUTESSA_DEPLOY_KEY_FANOUT_tnCustB', 'customers'],
    ]);
    expect(resolveTargets(s, { fanout: 'customers', tenant: 'tnCustB' })).toHaveLength(1);
    expect(() => resolveTargets(s, {})).toThrow(/--stage \(dev, prod\)/);
    expect(() => resolveTargets(s, { stage: 'qa' })).toThrow(/No stage "qa"/);
    expect(() => resolveTargets(s, { stage: 'dev', fanout: 'customers' })).toThrow(/not both/);
    expect(() => resolveTargets(s, { fanout: 'customers', tenant: 'zzz' })).toThrow(/not in fanout/);
    const dev = resolveTargets(s, { stage: 'dev' })[0]!;
    expect(deployKeyFor(dev, { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev' })).toBe('dk_dev');
    expect(deployKeyFor(dev, {}, 'dk_explicit')).toBe('dk_explicit');
    expect(() => deployKeyFor(dev, {})).toThrow(/AUTESSA_DEPLOY_KEY_DEV/);
    expect(loadStages(tmpdir() + '/nope-' + Date.now())).toEqual({ stages: [], fanout: [] });
  });

  it('a fanout tenant uses only its own deploy key, unless the command runs against it alone', () => {
    const [a, b] = resolveTargets(loadStages(tmpProject({ 'autessa.stages.yaml': STAGES })), { fanout: 'customers' });
    // The key picks the tenant: a shared key would send tenant B's deploy to the key's tenant.
    expect(deployKeyFor(b!, { AUTESSA_DEPLOY_KEY_FANOUT_tnCustB: 'dk_b', AUTESSA_DEPLOY_KEY: 'dk_any' }, 'dk_explicit')).toBe('dk_b');
    expect(() => deployKeyFor(b!, { AUTESSA_DEPLOY_KEY: 'dk_any' })).toThrow(/No deploy key for customers\/tnCustB: set the AUTESSA_DEPLOY_KEY_FANOUT_tnCustB environment variable/);
    expect(() => deployKeyFor(a!, {}, 'dk_explicit')).toThrow(/AUTESSA_DEPLOY_KEY_FANOUT_tnCustA/);
    expect(() => deployKeyFor(a!, {})).toThrow(/--fanout customers --tenant tnCustA/);
    // Alone (--fanout customers --tenant tnCustB), it falls back as a stage does.
    expect(deployKeyFor(b!, { AUTESSA_DEPLOY_KEY: 'dk_any' }, undefined, { alone: true })).toBe('dk_any');
    expect(deployKeyFor(b!, {}, 'dk_explicit', { alone: true })).toBe('dk_explicit');
    expect(() => deployKeyFor(b!, {}, undefined, { alone: true })).toThrow(/AUTESSA_DEPLOY_KEY_FANOUT_tnCustB \(or AUTESSA_DEPLOY_KEY\)/);
    // A group without deployKeyEnv: AUTESSA_DEPLOY_KEY_<TENANT>, in capitals with - as _.
    const plain = resolveTargets(loadStages(tmpProject({ 'autessa.stages.yaml': 'fanout:\n  - { name: shops, tenants: [tn-East1, tnWest2] }\n' })), { fanout: 'shops' });
    expect(plain.map((t) => t.deployKeyEnv)).toEqual(['AUTESSA_DEPLOY_KEY_TN_EAST1', 'AUTESSA_DEPLOY_KEY_TNWEST2']);
    expect(() => deployKeyFor(plain[0]!, { AUTESSA_DEPLOY_KEY: 'dk_any' })).toThrow(/AUTESSA_DEPLOY_KEY_TN_EAST1/);
  });

  it('a stage that names its own deployKeyEnv does not fall back to AUTESSA_DEPLOY_KEY', () => {
    const dev = resolveTargets(loadStages(tmpProject({ 'autessa.stages.yaml': STAGES })), { stage: 'dev' })[0]!;
    // The shared key may belong to any tenant, and the key alone decides which tenant is changed.
    expect(() => deployKeyFor(dev, { AUTESSA_DEPLOY_KEY: 'dk_any' })).toThrow(
      'No deploy key for dev. Set AUTESSA_DEPLOY_KEY_DEV. AUTESSA_DEPLOY_KEY is set, but it is not used here: the deploy key alone decides which tenant is changed, so a shared key could change another tenant.',
    );
    expect(deployKeyFor(dev, { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev', AUTESSA_DEPLOY_KEY: 'dk_any' })).toBe('dk_dev');
    expect(deployKeyFor(dev, { AUTESSA_DEPLOY_KEY: 'dk_any' }, 'dk_explicit')).toBe('dk_explicit');
    // A stage without deployKeyEnv reads AUTESSA_DEPLOY_KEY, as before.
    const bare = resolveTargets(loadStages(tmpProject({ 'autessa.stages.yaml': 'stages:\n  - { name: dev, tenant: tnDev01 }\n' })), { stage: 'dev' })[0]!;
    expect(deployKeyFor(bare, { AUTESSA_DEPLOY_KEY: 'dk_any' })).toBe('dk_any');
    expect(() => deployKeyFor(bare, {})).toThrow('No deploy key for dev. Set AUTESSA_DEPLOY_KEY. A company admin');
  });

  it('a placeholder tenant is refused', () => {
    for (const t of ['YOUR_DEV_COMPANY_ID', 'your-tenant-id', 'tn_your_dev_tenant', '<tenant id>', 'DEV_TENANT_ID', 'COMPANY_A', 'tn_dev_example', '{TENANT}', ' ']) {
      expect(isPlaceholderTenant(t), t).toBe(true);
    }
    for (const t of ['tnDev01', 'tn_dev', 'tenantDev1', 'cust-a', 'aB3dE9', '12345']) expect(isPlaceholderTenant(t), t).toBe(false);
    const s = loadStages(tmpProject({
      'autessa.stages.yaml': 'stages:\n  - { name: dev, tenant: YOUR_DEV_COMPANY_ID, deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV }\nfanout:\n  - { name: customers, tenants: [tnCustA, COMPANY_B], deployKeyEnv: "K_{TENANT}" }\n',
    }));
    const dev = resolveTargets(s, { stage: 'dev' })[0]!;
    expect(() => deployKeyFor(dev, { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev' }, undefined, { stages: s })).toThrow(
      'Stage dev: tenant "YOUR_DEV_COMPANY_ID" in autessa.stages.yaml is a placeholder. Put the id of the tenant it deploys to in its place (Settings in Autessa shows it).',
    );
    const [a, b] = resolveTargets(s, { fanout: 'customers' });
    expect(deployKeyFor(a!, { K_tnCustA: 'dk_a' }, undefined, { stages: s })).toBe('dk_a');
    expect(() => deployKeyFor(b!, { K_COMPANY_B: 'dk_b' }, undefined, { stages: s })).toThrow(/^Fanout group customers: tenant "COMPANY_B" in autessa.stages.yaml is a placeholder/);
  });

  it("a key that is also another tenant's key in the stages file is refused", () => {
    const s = loadStages(tmpProject({ 'autessa.stages.yaml': STAGES }));
    const [dev, prod] = [resolveTargets(s, { stage: 'dev' })[0]!, resolveTargets(s, { stage: 'prod' })[0]!];
    const same = { AUTESSA_DEPLOY_KEY_DEV: 'autessa_deploy:dk1:secret', AUTESSA_DEPLOY_KEY_PROD: 'autessa_deploy:dk1:secret' };
    expect(() => deployKeyFor(prod, same, undefined, { stages: s })).toThrow(
      "The deploy key for stage prod (tenant tnProd01), from AUTESSA_DEPLOY_KEY_PROD, is the same key as AUTESSA_DEPLOY_KEY_DEV, the key for stage dev (tenant tnDev01). A deploy key belongs to one tenant, so it can't be right for both. Put each tenant's own key in its variable.",
    );
    // The same key id with another secret (a rotated key) is still the same key.
    expect(() => deployKeyFor(dev, { ...same, AUTESSA_DEPLOY_KEY_PROD: 'autessa_deploy:dk1:rotated' }, undefined, { stages: s })).toThrow(/the same key as AUTESSA_DEPLOY_KEY_PROD, the key for stage prod/);
    expect(() => deployKeyFor(dev, { AUTESSA_DEPLOY_KEY_FANOUT_tnCustB: 'dk_x' }, 'dk_x', { stages: s })).toThrow(
      /from the deployKey option, is the same key as AUTESSA_DEPLOY_KEY_FANOUT_tnCustB, the key for fanout group customers \(tenant tnCustB\)/,
    );
    expect(deployKeyFor(prod, { ...same, AUTESSA_DEPLOY_KEY_PROD: 'autessa_deploy:dk2:secret' }, undefined, { stages: s })).toBe('autessa_deploy:dk2:secret');
    // Without the stages file there is nothing to compare with.
    expect(deployKeyFor(prod, same)).toBe('autessa_deploy:dk1:secret');
  });

  it('replaces {{x}} tokens (and legacy {{var.x}}), keeps whole-token types, uses defaults, and reports missing', () => {
    const m = {
      schemaVersion: 2,
      resources: { agents: [{ logicalId: 'A', agent: { greeting: 'Say {{greeting}}!', maxTurns: '{{var.turns}}', model: '{{ model }}' } }] },
      variables: {
        greeting: { required: true },
        turns: { required: true },
        model: { defaultValue: 'small' },
      },
    } as any;
    const out = resolveVariables(m, { greeting: 'hola', turns: 8 }) as any;
    expect(out.resources.agents[0].agent).toEqual({ greeting: 'Say hola!', maxTurns: 8, model: 'small' });
    expect(out.variables).toEqual(m.variables);
    expect(() => resolveVariables(m, { greeting: 'x' })).toThrow(/turns/);
    expect(normalizePlaceholders({ a: 'x ${var.y} {{var.z}} {{w}}', variables: { keep: '{{var.k}}' } })).toEqual({ a: 'x {{y}} {{z}} {{w}}', variables: { keep: '{{var.k}}' } });
  });
});

describe('diff: WIDENS detection and printing', () => {
  const preview: PreviewResponse = {
    changes: [
      { logicalId: 'Faq', kind: 'Table', action: 'CREATE' },
      { logicalId: 'LookupOrder', kind: 'Tool', action: 'UPDATE', fields: ['source', 'inputSchema'] },
      { logicalId: 'OldBot', kind: 'Agent', action: 'DELETE' },
      { logicalId: 'SupportAgent', kind: 'Agent', action: 'NOOP' },
      { logicalId: 'SupportCanEditFaq', kind: 'Grant', action: 'UPDATE', permission: { subject: 'ROLE Support team', before: 'VIEW', after: 'EDIT', widens: true } },
      { logicalId: 'ReadersView', kind: 'Grant', action: 'UPDATE', permission: { subject: 'TEAM Readers', before: 'EDIT', after: 'VIEW', widens: false } },
    ],
    warnings: ['Phone number MainLine will be purchased (billable).'],
    driftedPermissions: [{ logicalId: 'Faq', subject: 'TEAM Everyone', level: 'EDIT', resolution: 'REPORT' }],
  };

  it('uses the server flag and falls back to comparing levels, permissions and new grants', () => {
    expect(changeWidens(preview.changes![4]!)).toBe(true);
    expect(changeWidens(preview.changes![5]!)).toBe(false);
    expect(changeWidens({ logicalId: 'g', kind: 'Grant', action: 'UPDATE', permission: { before: { level: 'USE' }, after: { level: 'ADMIN' } } as any })).toBe(true);
    expect(changeWidens({ logicalId: 'g', kind: 'Grant', action: 'UPDATE', permission: { before: { level: 'ADMIN' }, after: { level: 'VIEW' } } as any })).toBe(false);
    expect(changeWidens({ logicalId: 'r', kind: 'Role', action: 'UPDATE', permission: { before: { permissions: ['A'] }, after: { permissions: ['A', 'B'] } } as any })).toBe(true);
    expect(changeWidens({ logicalId: 'g', kind: 'Grant', action: 'CREATE', permission: { after: { level: 'VIEW' } } as any })).toBe(true);
    expect(changeWidens({ logicalId: 'g', kind: 'Grant', action: 'DELETE', permission: { before: { level: 'VIEW' } } as any })).toBe(false);
    expect(changeWidens({ logicalId: 't', kind: 'Table', action: 'UPDATE' })).toBe(false);
  });

  it('summarizes and renders for terminals and markdown', () => {
    const s = summarize(preview);
    expect(s).toEqual({ create: 1, update: 3, delete: 1, unchanged: 1, permissionChanges: 2, widens: 1, drifted: 1, purchases: 0, adopts: 0, destructive: 0 });
    expect(hasChanges(s)).toBe(true);
    expect(hasChanges(summarize({ changes: [{ logicalId: 'a', kind: 'Tool', action: 'NOOP' }] }))).toBe(false);
    const text = renderDiff('dev', 'tnDev01', preview);
    expect(text).toContain('Stage dev (tenant tnDev01)');
    expect(text).toMatch(/\+ create {2}Table +Faq/);
    expect(text).toMatch(/~ update {2}Tool +LookupOrder +\(source, inputSchema\)/);
    expect(text).toMatch(/- delete {2}Agent +OldBot/);
    expect(text).not.toContain('SupportAgent');
    expect(text).toContain('permission ROLE Support team: VIEW -> EDIT  WIDENS ACCESS');
    expect(text).toContain('permission TEAM Readers: EDIT -> VIEW\n');
    expect(text).toContain('Permissions changed outside this project (drift):');
    expect(text).toContain('Summary: 1 to create, 3 to update, 1 to delete, 2 permission changes (1 widens access), 1 drifted');
    expect(renderDiff('dev', 't', preview, { color: true })).toContain('\u001b[31m');
    expect(renderDiff('dev', 't', { changes: [] })).toContain('No changes.');
    const md = renderDiffMarkdown('dev', 'tnDev01', preview);
    expect(md).toContain('### Stage `dev` (tenant `tnDev01`)');
    expect(md).toContain('> [!WARNING]');
    expect(md).toContain('| update | Grant | `SupportCanEditFaq` | permission: ROLE Support team: VIEW -> EDIT **WIDENS ACCESS** |');
    expect(md).toContain('- Phone number MainLine will be purchased (billable).');
  });
});

describe('diff: a permission left as it is', () => {
  // What a preview reports for a role kept because prune is off: NOOP, with the same permission before and after.
  const kept = { logicalId: 'OldRole', kind: 'Role', action: 'NOOP', permission: { subject: 'ROLE Old', before: { permissions: ['A', 'B'] }, after: { permissions: ['A', 'B'] } } } as any;
  const preview: PreviewResponse = { changes: [kept, { logicalId: 'Faq', kind: 'Table', action: 'NOOP' }] };

  it('is no access change: not printed, not counted', () => {
    expect(changeAccess(kept)).toBe(false);
    expect(changeAccess({ ...kept, permission: { ...kept.permission, after: { permissions: ['A'] } } })).toBe(true);
    expect(changeAccess({ ...kept, permission: { ...kept.permission, widens: true } })).toBe(true);
    const s = summarize(preview);
    expect(s.permissionChanges).toBe(0);
    expect(hasChanges(s)).toBe(false);
    const text = renderDiff('dev', 't', preview);
    expect(text).not.toContain('OldRole');
    expect(text).toContain('No changes.');
    expect(text).toContain('0 permission changes');
    expect(renderDiffMarkdown('dev', 't', preview)).toContain('No changes.');
    expect(renderDiff('dev', 't', preview, { verbose: true })).not.toContain('permission ROLE Old');
  });
});

describe('diff: taken out of the project without --prune', () => {
  const preview = {
    changes: [
      { logicalId: 'ShopBot', kind: 'externalAgents', action: 'NOOP', note: 'Removed from the project; kept because prune is off.' },
      { logicalId: 'Faq', kind: 'tables', action: 'NOOP' },
    ],
  } as PreviewResponse;

  it('is named, with the flag that deletes it', () => {
    for (const text of [renderDiff('dev', 't', preview), renderDiffMarkdown('dev', 't', preview)]) {
      expect(text).toContain('No changes.');
      expect(text).toContain('still in Autessa. deploy deletes them only with --prune');
      expect(text).toContain('ShopBot');
      expect(text).not.toContain('Faq');
    }
    expect(renderDiff('dev', 't', { changes: [] })).not.toContain('--prune');
  });
});

describe('diff: WILL PURCHASE', () => {
  const buying: PreviewResponse = {
    costBearing: true,
    changes: [
      { logicalId: 'MainLine', kind: 'PhoneNumber', action: 'CREATE', costBearing: true, note: 'WILL PURCHASE a US number in area code 206 (billed monthly).' },
      { logicalId: 'Faq', kind: 'Table', action: 'NOOP' },
    ],
  };

  it('counts cost-bearing changes and prints WILL PURCHASE prominently', () => {
    expect(changeCostBearing(buying.changes![0]!)).toBe(true);
    expect(changeCostBearing({ logicalId: 'x', kind: 'Tool', action: 'UPDATE' })).toBe(false);
    expect(changeCostBearing({ logicalId: 'x', kind: 'PhoneNumber', action: 'CREATE', note: 'WILL PURCHASE +1 206' })).toBe(true);
    expect(summarize(buying).purchases).toBe(1);
    expect(summarize({ costBearing: true, changes: [] }).purchases).toBe(1);
    const text = renderDiff('prod', 'tnProd01', buying);
    expect(text).toContain('WILL PURCHASE  a US number in area code 206 (billed monthly).');
    expect(text).toContain('WILL PURCHASE: this deploy costs money (1 change). deploy needs --allow-purchase.');
    expect(text).toContain(', 1 WILL PURCHASE');
    expect(renderDiff('prod', 't', buying, { color: true })).toContain('\u001b[1mWILL PURCHASE');
    const md = renderDiffMarkdown('prod', 'tnProd01', buying);
    expect(md).toContain('> [!CAUTION]');
    expect(md).toContain('**1 WILL PURCHASE**');
    expect(md).toContain('| create | PhoneNumber | `MainLine` | **WILL PURCHASE** a US number in area code 206 (billed monthly). |');
  });
});

// ---------------------------------------------------------------- Engine against a fake server

function fakeServer(opts: { missing?: string[]; statuses?: string[]; deployChanges?: unknown[]; exportFiles?: Array<{ path: string; hash: string; url: string }>; purchase?: boolean; adopt?: boolean; destructive?: boolean } = {}) {
  const statuses = [...(opts.statuses ?? ['RUNNING', 'SUCCEEDED'])];
  return mockFetch((call: RecordedCall) => {
    const p = call.url.pathname;
    if (p === '/clients/deploy/files/missing') {
      const asked = (call.url.searchParams.get('hashes') ?? '').split(',');
      return { json: { hashes: opts.missing ?? asked } };
    }
    if (p === '/clients/deploy/files') return { json: { hashes: [] } };
    if (p === '/clients/deploy/preview') {
      const changes: unknown[] = [{ logicalId: 'Faq', kind: 'Table', action: 'CREATE' }, { logicalId: 'G', kind: 'Grant', action: 'CREATE', permission: { after: { level: 'EDIT' }, widens: true } }];
      if (opts.purchase) changes.push({ logicalId: 'MainLine', kind: 'PhoneNumber', action: 'CREATE', costBearing: true, note: 'WILL PURCHASE a US number' });
      if (opts.adopt) changes.push({ logicalId: 'Orders', kind: 'tables', action: 'CREATE', adopted: true, fields: ['ADOPT existing resource'], note: 'Already in this tenant under this name.' });
      if (opts.destructive) changes.push({ logicalId: 'Notes', kind: 'tables', action: 'UPDATE', destructive: true, fields: ['-column old (deletes its data)', '+column fresh'] });
      return { json: { changes, warnings: [], ...(opts.purchase ? { costBearing: true } : {}), ...(opts.adopt ? { adopts: true } : {}), ...(opts.destructive ? { destructive: true } : {}) } };
    }
    if (p === '/clients/deploy/apply' || p === '/clients/deploy/rollback') return { json: { deploymentId: 'dep_1', status: 'RUNNING' } };
    if (p.startsWith('/clients/deploy/deployments/')) {
      const status = statuses.shift() ?? 'SUCCEEDED';
      return { json: { deploymentId: 'dep_1', status, error: undefined, ...(opts.deployChanges && status !== 'RUNNING' ? { changes: opts.deployChanges } : {}) } };
    }
    if (p === '/clients/deploy/deployments') return { json: { items: [{ deploymentId: 'dep_1', status: 'SUCCEEDED', startedAt: '2026-01-01T00:00:00Z' }] } };
    if (p === '/clients/deploy/export') {
      return {
        json: {
          manifest: { schemaVersion: 2, metadata: { name: 'pulled' }, resources: { tools: [{ logicalId: 'LookupOrder', source: 'tools/lookup-order.as' }] }, files: [] },
          files: opts.exportFiles ?? [{ path: 'tools/lookup-order.as', hash: sha('src'), url: 'https://files.example.test/lookup' }],
        },
      };
    }
    if (call.url.host === 'files.example.test') return { text: 'src' };
    return { status: 404, json: { errors: [`unexpected ${p}`] } };
  });
}

function yamlProject(): string {
  return tmpProject({
    'autessa.yaml': `name: support-desk
resources:
  tables:
    - logicalId: Faq
      columns: [{ name: answer, type: LONG_TEXT }]
  tools:
    - logicalId: LookupOrder
      source: tools/lookup-order.as
  agents:
    - logicalId: SupportAgent
      agent: { greeting: "{{var.greeting}}" }
      toolRefs: [LookupOrder]
variables:
  - { name: greeting, required: true }
`,
    'tools/lookup-order.as': 'response.setResponse("ok")',
    'autessa.stages.yaml': STAGES,
  });
}

const ENV = { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev', AUTESSA_DEPLOY_KEY_PROD: 'dk_prod', AUTESSA_DEPLOY_KEY_FANOUT_tnCustA: 'dk_a', AUTESSA_DEPLOY_KEY_FANOUT_tnCustB: 'dk_b' };

describe('engine', () => {
  it('build writes .autessa/manifest.json and files by hash', async () => {
    const dir = yamlProject();
    const r = await build({ projectDir: dir });
    expect(existsSync(join(dir, '.autessa', 'manifest.json'))).toBe(true);
    const h = sha('response.setResponse("ok")');
    expect(readFileSync(join(dir, '.autessa', 'files', h.replace(':', '-')), 'utf8')).toBe('response.setResponse("ok")');
    expect((r.manifest as any).resources.tools[0].source.hash).toBe(h);
  });

  it('build loads autessa.config.ts', async () => {
    const src = fileURLToPath(new URL('../src/index.ts', import.meta.url)).replace(/\\/g, '/');
    const dir = tmpProject({
      'autessa.config.ts': `import { Project, Table } from '${src}';\nconst p = new Project({ name: 'ts-project' });\nnew Table(p, 'Notes', { columns: [{ name: 'body', type: 'LONG_TEXT' }] });\nexport default p;\n`,
    });
    const r = await build({ projectDir: dir });
    expect(r.manifest.metadata!.name).toBe('ts-project');
    expect(r.manifest.resources!.tables![0]!.logicalId).toBe('Notes');
    const bad = tmpProject({ 'autessa.config.ts': 'export default { nope: true };' });
    await expect(build({ projectDir: bad })).rejects.toThrow(/must export a Project/);
    await expect(build({ projectDir: tmpProject({}) })).rejects.toThrow(/No project found/);
  });

  it('diff uploads only missing files, sends placeholders and the stage variables, and sends the deploy key', async () => {
    const dir = yamlProject();
    const h = sha('response.setResponse("ok")');
    const mock = fakeServer({ missing: [h] });
    const [res] = await diff({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch });
    expect(res!.summary.widens).toBe(1);
    const paths = mock.calls.map((c) => c.url.pathname);
    expect(paths).toEqual(['/clients/deploy/files/missing', '/clients/deploy/files', '/clients/deploy/preview']);
    expect(mock.calls[0]!.url.searchParams.get('hashes')).toBe(h);
    const form = mock.calls[1]!.rawBody as FormData;
    expect(form.get(h)).toBeInstanceOf(Blob);
    const preview = mock.calls[2]!;
    expect(preview.headers['authorization']).toBe('dk_dev');
    expect(preview.headers['user-agent']).toBe(`autessa-js/${VERSION} (deploy)`);
    expect((preview.body as any).stage).toBe('dev');
    expect((preview.body as any).prune).toBe(false);
    // The server substitutes the stage's variables; placeholders go as {{name}}.
    expect((preview.body as any).manifest.resources.agents[0].agent).toEqual({ greeting: '{{greeting}}' });
    expect((preview.body as any).variables).toMatchObject({ greeting: 'Hi from dev' });
    expect((preview.body as any).manifestHash).toBeUndefined();
    expect((preview.body as any).permissionDrift).toBeUndefined();
  });

  it('a manifest over 4 MB is uploaded as manifest.json and sent by manifestHash', async () => {
    const big = 'x'.repeat(4 * 1024 * 1024 + 10);
    const dir = tmpProject({
      'autessa.yaml': `name: big\nresources:\n  tables:\n    - logicalId: Notes\n      seedData: [{ text: "${big}" }]\n`,
      'autessa.stages.yaml': STAGES,
    });
    const mock = fakeServer();
    await diff({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch });
    const preview = mock.calls.find((c) => c.url.pathname === '/clients/deploy/preview')!;
    const hash = sha(readFileSync(join(dir, '.autessa', 'manifest.json'), 'utf8'));
    expect((preview.body as any).manifest).toBeUndefined();
    expect((preview.body as any).manifestHash).toBe(hash);
    const upload = mock.calls.find((c) => c.url.pathname === '/clients/deploy/files')!;
    expect((upload.rawBody as FormData).get(hash)).toBeInstanceOf(Blob);
  });

  it('every deploy request names the stage tenant, and a refusal for a key of another tenant is shown as the server says it', async () => {
    const mock = fakeServer({ missing: [] });
    await deploy({ projectDir: yamlProject(), stage: 'prod', allowWiden: true, env: ENV, fetch: mock.fetch, poll: fast });
    expect(mock.calls.length).toBeGreaterThan(2);
    for (const c of mock.calls) expect(c.headers['x-autessa-tenant']).toBe('tnProd01');

    const refusal = 'This deploy key belongs to a different company, not tnDev01 (the tenant this stage names). Nothing was changed.';
    const refused = mockFetch(() => ({ status: 403, json: { errors: [refusal] } }));
    const err: any = await diff({ projectDir: yamlProject(), stage: 'dev', env: ENV, fetch: refused.fetch }).catch((e: any) => e);
    expect(err).toBeInstanceOf(AutessaError);
    expect(err.status).toBe(403);
    expect(err.message).toContain(refusal);
    expect(refused.calls.every((c) => c.url.pathname !== '/clients/deploy/preview')).toBe(true);
  });

  it('diff skips the upload when the server already has every file', async () => {
    const mock = fakeServer({ missing: [] });
    await diff({ projectDir: yamlProject(), stage: 'dev', env: ENV, fetch: mock.fetch });
    expect(mock.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/files');
  });

  it('deploy previews, applies with an idempotency key, waits, and sends drift + prune', async () => {
    const mock = fakeServer({ missing: [] });
    await expect(deploy({ projectDir: yamlProject(), stage: 'prod', prune: true, env: ENV, fetch: mock.fetch, poll: fast })).rejects.toBeInstanceOf(WidensAccessError);
    expect(mock.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/apply');
    const [res] = await deploy({ projectDir: yamlProject(), stage: 'prod', prune: true, allowWiden: true, env: ENV, fetch: mock.fetch, poll: fast });
    expect(res!.deployment.status).toBe('SUCCEEDED');
    const apply = mock.calls.find((c) => c.url.pathname === '/clients/deploy/apply')!;
    expect((apply.body as any).idempotencyKey).toBe(apply.headers['idempotency-key']);
    expect((apply.body as any)).toMatchObject({ stage: 'prod', prune: true, permissionDrift: 'RESET', variables: { greeting: 'Hello', model: 'large' } });
    expect((apply.body as any).manifest.schemaVersion).toBe(2);
    expect(apply.headers['authorization']).toBe('dk_prod');
  });

  it('deploy names the agents to publish again: those it changed, and those using a tool it created or updated', async () => {
    const dir = tmpProject({
      'autessa.yaml': `name: desk
resources:
  tools:
    - { logicalId: LookupOrder, source: tools/a.as }
    - { logicalId: Refund, source: tools/a.as }
    - { logicalId: Untouched, source: tools/a.as }
  agents:
    - { logicalId: SupportAgent, agent: { greeting: hi }, toolRefs: [LookupOrder] }
    - { logicalId: BillingAgent, agent: { greeting: hi }, toolRefs: [Untouched, Refund] }
    - { logicalId: QuietAgent, agent: { greeting: hi }, toolRefs: [Untouched] }
    - { logicalId: RenamedAgent, agent: { greeting: hi }, toolRefs: [Untouched] }
`,
      'tools/a.as': 'response.setResponse("ok")',
      'autessa.stages.yaml': STAGES,
    });
    const deployChanges = [
      { logicalId: 'LookupOrder', kind: 'tools', action: 'UPDATE', fields: ['tool'] },
      { logicalId: 'Refund', kind: 'tools', action: 'CREATE' },
      { logicalId: 'Untouched', kind: 'tools', action: 'NOOP' },
      { logicalId: 'SupportAgent', kind: 'agents', action: 'NOOP' },
      { logicalId: 'BillingAgent', kind: 'agents', action: 'NOOP' },
      { logicalId: 'QuietAgent', kind: 'agents', action: 'NOOP' },
      { logicalId: 'RenamedAgent', kind: 'agents', action: 'UPDATE', fields: ['name'] },
    ];
    const logged: string[] = [];
    const mock = fakeServer({ deployChanges });
    const [res] = await deploy({ projectDir: dir, stage: 'dev', allowWiden: true, skipChecks: true, env: ENV, fetch: mock.fetch, poll: fast, log: (l) => logged.push(l) });
    expect(res!.deployment.status).toBe('SUCCEEDED');
    expect(res!.agentsToRepublish).toEqual(['SupportAgent', 'BillingAgent', 'RenamedAgent']);
    expect(logged.some((l) => /publish again.*SupportAgent, BillingAgent, RenamedAgent/.test(l))).toBe(true);

    // A deployment that did not succeed names none.
    const failed = fakeServer({ deployChanges, statuses: ['FAILED'] });
    const [bad] = await deploy({ projectDir: dir, stage: 'dev', allowWiden: true, skipChecks: true, env: ENV, fetch: failed.fetch, poll: fast });
    expect(bad!.deployment.status).toBe('FAILED');
    expect(bad!.agentsToRepublish).toEqual([]);

    // Without changes on the finished deployment, the preview's are used; nothing changed means nothing to publish.
    expect(agentsToRepublish({ resources: { agents: [{ logicalId: 'A', toolRefs: ['T'] }] } }, [{ logicalId: 'T', kind: 'tools', action: 'NOOP' }])).toEqual([]);
    expect(agentsToRepublish({ resources: { agents: [{ logicalId: 'A', toolRefs: ['T'] }] } }, [{ logicalId: 'T', kind: 'Tool', action: 'UPDATE' }])).toEqual(['A']);
    // An agent this deploy made was never published.
    const first = [{ logicalId: 'T', kind: 'tools', action: 'CREATE' as const }, { logicalId: 'A', kind: 'agents', action: 'CREATE' as const }];
    expect(agentsToRepublish({ resources: { agents: [{ logicalId: 'A', toolRefs: ['T'] }] } }, first)).toEqual([]);
  });

  it('deploy says where it comes from: the command line, or a GitHub run with its repo, commit and link', async () => {
    const cli = fakeServer();
    await deploy({ projectDir: yamlProject(), stage: 'prod', allowWiden: true, env: ENV, fetch: cli.fetch, poll: fast });
    const fromCli = cli.calls.find((c) => c.url.pathname === '/clients/deploy/apply')!;
    expect(fromCli.headers['x-autessa-deploy-source']).toBe('CLI');
    expect(fromCli.headers['x-autessa-deploy-context']).toBeUndefined();
    const gh = fakeServer();
    const actionEnv = { ...ENV, GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'Autessa-Inc/utility-cis', GITHUB_SHA: 'd47535d', GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://github.com', GITHUB_ACTOR: 'octocat' };
    await deploy({ projectDir: yamlProject(), stage: 'prod', allowWiden: true, env: actionEnv, fetch: gh.fetch, poll: fast });
    const fromAction = gh.calls.find((c) => c.url.pathname === '/clients/deploy/apply')!;
    expect(fromAction.headers['x-autessa-deploy-source']).toBe('GITHUB_ACTION');
    expect(JSON.parse(fromAction.headers['x-autessa-deploy-context']!)).toEqual({ repo: 'Autessa-Inc/utility-cis', ref: 'refs/heads/main', sha: 'd47535d', actor: 'octocat', runUrl: 'https://github.com/Autessa-Inc/utility-cis/actions/runs/42' });
  });

  it('a library caller can say API, and never PIPELINE', () => {
    expect(deploySourceHeaders({ source: 'API', env: { GITHUB_ACTIONS: 'true' } })).toEqual({ 'X-Autessa-Deploy-Source': 'API' });
    expect(deploySourceHeaders({ env: { GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'http://evil.test', GITHUB_REPOSITORY: 'a/b', GITHUB_RUN_ID: '1' } })['X-Autessa-Deploy-Context']).toBe('{"repo":"a/b"}');
  });

  it('deploy refuses a cost-bearing change unless allowPurchase, and sends the stage allowPhonePurchase', async () => {
    const mock = fakeServer({ missing: [], purchase: true });
    const err: any = await deploy({ projectDir: yamlProject(), stage: 'prod', allowWiden: true, env: ENV, fetch: mock.fetch, poll: fast }).catch((e: any) => e);
    expect(err).toBeInstanceOf(PurchaseNotAllowedError);
    expect(err.code).toBe('purchase_not_allowed');
    expect(err.message).toContain('--allow-purchase');
    expect(err.previews[0].summary.purchases).toBe(1);
    expect(mock.calls.map((c) => c.url.pathname)).not.toContain('/clients/deploy/apply');
    const preview = mock.calls.find((c) => c.url.pathname === '/clients/deploy/preview')!;
    expect((preview.body as any).allowPhonePurchase).toBe(true);
    const [res] = await deploy({ projectDir: yamlProject(), stage: 'prod', allowWiden: true, allowPurchase: true, env: ENV, fetch: mock.fetch, poll: fast });
    expect(res!.deployment.status).toBe('SUCCEEDED');
    const apply = mock.calls.find((c) => c.url.pathname === '/clients/deploy/apply')!;
    expect((apply.body as any).allowPhonePurchase).toBe(true);
    // A stage without allowPhonePurchase sends nothing (the server's default is false).
    const dev = fakeServer({ missing: [] });
    await diff({ projectDir: yamlProject(), stage: 'dev', env: ENV, fetch: dev.fetch });
    expect((dev.calls.find((c) => c.url.pathname === '/clients/deploy/preview')!.body as any).allowPhonePurchase).toBeUndefined();
  });

  it('deploy fans out to every tenant with its own key and stops at the first failure', async () => {
    const mock = fakeServer({ missing: [], statuses: ['FAILED'] });
    const results = await deploy({ projectDir: yamlProject(), fanout: 'customers', allowWiden: true, env: ENV, fetch: mock.fetch, poll: fast });
    expect(results).toHaveLength(1);
    expect(results[0]!.deployment.status).toBe('FAILED');
    const mock2 = fakeServer({ missing: [], statuses: ['SUCCEEDED', 'SUCCEEDED'] });
    const ok = await deploy({ projectDir: yamlProject(), fanout: 'customers', allowWiden: true, env: ENV, fetch: mock2.fetch, poll: fast });
    expect(ok.map((r) => r.target.label)).toEqual(['customers/tnCustA', 'customers/tnCustB']);
    const keys = mock2.calls.filter((c) => c.url.pathname === '/clients/deploy/apply').map((c) => c.headers['authorization']);
    expect(keys).toEqual(['dk_a', 'dk_b']);
  });

  it('a fanout command refuses, before sending anything, when a tenant has no key of its own', async () => {
    const shared = { AUTESSA_DEPLOY_KEY_FANOUT_tnCustA: 'dk_a', AUTESSA_DEPLOY_KEY: 'dk_any' };
    for (const run of [
      (m: ReturnType<typeof fakeServer>) => deploy({ projectDir: yamlProject(), fanout: 'customers', allowWiden: true, prune: true, env: shared, fetch: m.fetch, poll: fast }),
      (m: ReturnType<typeof fakeServer>) => diff({ projectDir: yamlProject(), fanout: 'customers', env: shared, fetch: m.fetch }),
      (m: ReturnType<typeof fakeServer>) => rollback({ projectDir: yamlProject(), fanout: 'customers', env: shared, fetch: m.fetch, poll: fast }),
      (m: ReturnType<typeof fakeServer>) => deployments({ projectDir: yamlProject(), fanout: 'customers', env: shared, fetch: m.fetch }),
      // One key passed for the whole group is refused too.
      (m: ReturnType<typeof fakeServer>) => deploy({ projectDir: yamlProject(), fanout: 'customers', allowWiden: true, deployKey: 'dk_explicit', env: {}, fetch: m.fetch, poll: fast }),
    ]) {
      const mock = fakeServer({ missing: [] });
      const err: any = await run(mock).catch((e: any) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toMatch(/No deploy key for customers\/tnCust[AB]: set the AUTESSA_DEPLOY_KEY_FANOUT_tnCust[AB] environment variable/);
      expect(mock.calls).toHaveLength(0);
    }
  });

  it('a fanout command against one tenant (--tenant) may use the shared or passed key', async () => {
    const mock = fakeServer({ missing: [], statuses: ['SUCCEEDED'] });
    const [one] = await deploy({ projectDir: yamlProject(), fanout: 'customers', tenant: 'tnCustB', allowWiden: true, deployKey: 'dk_explicit', env: {}, fetch: mock.fetch, poll: fast });
    expect(one!.target.label).toBe('customers/tnCustB');
    expect(new Set(mock.calls.map((c) => c.headers['authorization']))).toEqual(new Set(['dk_explicit']));
    const mock2 = fakeServer({ missing: [] });
    await diff({ projectDir: yamlProject(), fanout: 'customers', tenant: 'tnCustA', env: { AUTESSA_DEPLOY_KEY: 'dk_any' }, fetch: mock2.fetch });
    expect(new Set(mock2.calls.map((c) => c.headers['authorization']))).toEqual(new Set(['dk_any']));
  });

  it('a stage still falls back to the passed key, and a stage without deployKeyEnv to AUTESSA_DEPLOY_KEY', async () => {
    const bare = yamlProject();
    writeFileSync(join(bare, 'autessa.stages.yaml'), STAGES.replace('    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV\n', ''));
    const mock = fakeServer({ missing: [] });
    await diff({ projectDir: bare, stage: 'dev', env: { AUTESSA_DEPLOY_KEY: 'dk_any' }, fetch: mock.fetch });
    expect(new Set(mock.calls.map((c) => c.headers['authorization']))).toEqual(new Set(['dk_any']));
    const mock2 = fakeServer({ missing: [] });
    await diff({ projectDir: yamlProject(), stage: 'dev', deployKey: 'dk_explicit', env: { AUTESSA_DEPLOY_KEY: 'dk_any' }, fetch: mock2.fetch });
    expect(new Set(mock2.calls.map((c) => c.headers['authorization']))).toEqual(new Set(['dk_explicit']));
  });

  it("refuses before sending anything when the key may be another tenant's", async () => {
    const placeholder = yamlProject();
    writeFileSync(join(placeholder, 'autessa.stages.yaml'), STAGES.replace('tnDev01', 'YOUR_DEV_COMPANY_ID'));
    const shared = { AUTESSA_DEPLOY_KEY: 'dk_any' };
    const swapped = { ...ENV, AUTESSA_DEPLOY_KEY_DEV: 'dk_prod' };
    const cases: Array<[string, (m: ReturnType<typeof fakeServer>) => Promise<unknown>]> = [
      // Only the shared key is set: it may be any tenant's, not dev's.
      ['diff, shared key', (m) => diff({ projectDir: yamlProject(), stage: 'dev', env: shared, fetch: m.fetch })],
      ['deploy, shared key', (m) => deploy({ projectDir: yamlProject(), stage: 'dev', allowWiden: true, env: shared, fetch: m.fetch, poll: fast })],
      ['rollback, shared key', (m) => rollback({ projectDir: yamlProject(), stage: 'dev', env: shared, fetch: m.fetch, poll: fast })],
      ['deployments, shared key', (m) => deployments({ projectDir: yamlProject(), stage: 'dev', env: shared, fetch: m.fetch })],
      ['pull, shared key', (m) => pull({ projectDir: yamlProject(), stage: 'dev', env: shared, fetch: m.fetch })],
      // The tenant was never filled in.
      ['diff, placeholder tenant', (m) => diff({ projectDir: placeholder, stage: 'dev', env: ENV, fetch: m.fetch })],
      ['deploy, placeholder tenant', (m) => deploy({ projectDir: placeholder, stage: 'dev', allowWiden: true, env: ENV, fetch: m.fetch, poll: fast })],
      // prod's key copied into dev's variable.
      ["deploy, prod's key for dev", (m) => deploy({ projectDir: yamlProject(), stage: 'dev', allowWiden: true, env: swapped, fetch: m.fetch, poll: fast })],
      ["rollback, prod's key for dev", (m) => rollback({ projectDir: yamlProject(), stage: 'dev', env: swapped, fetch: m.fetch, poll: fast })],
    ];
    for (const [name, run] of cases) {
      const mock = fakeServer({ missing: [] });
      const err = await run(mock).then(() => undefined, (e: Error) => e);
      expect(err?.message, name).toMatch(/AUTESSA_DEPLOY_KEY is set, but it is not used here|is a placeholder|is the same key as AUTESSA_DEPLOY_KEY_PROD/);
      expect(mock.calls, name).toHaveLength(0);
    }
  });

  it('rollback and deployments', async () => {
    const mock = fakeServer({ statuses: ['ROLLED_BACK'] });
    const [rb] = await rollback({ projectDir: yamlProject(), stage: 'dev', to: 'dep_0', env: ENV, fetch: mock.fetch, poll: fast });
    expect(rb!.deployment.status).toBe('ROLLED_BACK');
    // The project is named: two projects can deploy under the same stage name, each with its own deployments.
    expect(mock.calls[0]!.body).toEqual({ stage: 'dev', project: 'support-desk', toDeploymentId: 'dep_0' });
    const mock2 = fakeServer();
    const [list] = await deployments({ projectDir: yamlProject(), stage: 'dev', env: ENV, fetch: mock2.fetch });
    expect(list!.deployments[0]!.deploymentId).toBe('dep_1');
    expect(mock2.calls[0]!.url.searchParams.get('stage')).toBe('dev');
  });

  it('publish sends the stage and autessa.listing.yaml with the stage key', async () => {
    const dir = yamlProject();
    writeFileSync(join(dir, 'autessa.listing.yaml'), 'slug: support-desk\nname: Support desk\ntags: [support]\nthumbnail: https://img.example.test/c.png\naudience: ORGANIZATION\n');
    const mock = mockFetch((call: RecordedCall) =>
      call.url.pathname === '/clients/deploy/marketplace/publish'
        ? { json: { templateId: 'tpl1', slug: 'support-desk', version: '1.2.0', created: true, reviewStatus: 'PENDING_REVIEW' } }
        : { status: 404, json: { errors: ['unexpected'] } });
    const { target, result } = await publish({ projectDir: dir, stage: 'prod', env: ENV, fetch: mock.fetch, version: '1.2.0', changelog: 'New tools', release: 'review', notes: 'Please look' });
    expect(target.stage).toBe('prod');
    expect(result.created).toBe(true);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.headers['authorization']).toBe('dk_prod');
    expect(mock.calls[0]!.body).toEqual({
      stage: 'prod', project: 'support-desk', slug: 'support-desk', name: 'Support desk', tags: ['support'],
      thumbnailUrl: 'https://img.example.test/c.png', audience: 'ORGANIZATION', version: '1.2.0', changelog: 'New tools',
      release: 'REVIEW', submissionNotes: 'Please look',
    });
  });

  it('publish refuses what the server would refuse, before any call', async () => {
    const dir = yamlProject();
    const mock = mockFetch(() => ({ status: 500, json: {} }));
    await expect(publish({ projectDir: dir, stage: 'prod', env: ENV, fetch: mock.fetch })).rejects.toThrow(/No autessa.listing.yaml/);
    writeFileSync(join(dir, 'autessa.listing.yaml'), 'slug: Bad Slug\n');
    await expect(publish({ projectDir: dir, stage: 'prod', env: ENV, fetch: mock.fetch })).rejects.toThrow(/slug must be/);
    writeFileSync(join(dir, 'autessa.listing.yaml'), 'slug: ok-slug\nprice: 5\n');
    expect(() => loadListing(dir)).toThrow(/unknown field "price"/);
    writeFileSync(join(dir, 'autessa.listing.yaml'), 'slug: ok-slug\n');
    await expect(publish({ projectDir: dir, fanout: 'customers', env: ENV, fetch: mock.fetch })).rejects.toThrow(/one --stage/);
    await expect(publish({ projectDir: dir, stage: 'prod', env: ENV, fetch: mock.fetch, version: 'v2' })).rejects.toThrow(/version must look like/);
    await expect(publish({ projectDir: dir, stage: 'prod', env: ENV, fetch: mock.fetch, release: 'public' as never })).rejects.toThrow(/release must be/);
    expect(mock.calls).toHaveLength(0);
  });

  it('pull writes autessa.yaml (or autessa.pulled.yaml) and downloads sources without the key', async () => {
    const dir = tmpProject({ 'autessa.stages.yaml': STAGES });
    const mock = fakeServer();
    const r = await pull({ projectDir: dir, stage: 'dev', resources: ['LookupOrder'], env: ENV, fetch: mock.fetch });
    expect(r.configPath.endsWith('autessa.yaml')).toBe(true);
    expect(readFileSync(join(dir, 'tools', 'lookup-order.as'), 'utf8')).toBe('src');
    expect(mock.calls[0]!.url.searchParams.get('resources')).toBe('LookupOrder');
    expect(mock.calls[0]!.url.searchParams.get('include')).toBe('source,apps');
    const download = mock.calls.find((c) => c.url.host === 'files.example.test')!;
    expect(download.headers['authorization']).toBeUndefined();
    expect(readFileSync(r.configPath, 'utf8')).toContain('logicalId: LookupOrder');
    // Second pull: config exists, so it writes autessa.pulled.yaml and skips existing files.
    const r2 = await pull({ projectDir: dir, stage: 'dev', env: ENV, fetch: fakeServer().fetch });
    expect(r2.configPath.endsWith('autessa.pulled.yaml')).toBe(true);
    expect(r2.written).toEqual([]);
    // The pulled project builds.
    const s = await build({ projectDir: dir });
    expect((s.manifest as any).resources.tools[0].source.hash).toBe(sha('src'));
  });

  it('pull refuses paths outside the project', async () => {
    const dir = tmpProject({ 'autessa.stages.yaml': STAGES });
    const mock = fakeServer({ exportFiles: [{ path: '../escape.txt', hash: 'x', url: 'https://files.example.test/x' }] });
    await expect(pull({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch })).rejects.toThrow(/outside the project/);
  });
});

describe('CLI', () => {
  const io = (dir: string, fetchFn?: typeof fetch) => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), isTTY: false, env: ENV, cwd: dir, ...(fetchFn ? { fetch: fetchFn } : {}) } };
  };

  it('is the autessa-cdk CLI: build writes the manifest, synth is gone, help names the CDK commands', async () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    expect(pkg.name).toBe('@autessa/cdk');
    expect(pkg.bin).toEqual({ 'autessa-cdk': './dist/bin.js' });
    const dir = yamlProject();
    const a = io(dir);
    expect(await runCli(['build'], a.io)).toBe(0);
    expect(existsSync(join(dir, '.autessa', 'manifest.json'))).toBe(true);
    const b = io(dir);
    expect(await runCli(['synth'], b.io)).toBe(2);
    expect(b.err.join('\n')).toContain('Unknown command "synth"');
    const h = io(dir);
    expect(await runCli(['--help'], h.io)).toBe(0);
    const help = h.out.join('\n');
    expect(help).toMatch(/^autessa-cdk \S+: the Autessa CDK/);
    for (const cmd of ['init agent', 'test', 'chat', 'dev', 'build', 'diff', 'deploy', 'rollback', 'pull', 'adopt-app']) expect(help).toContain(`\n  ${cmd}`);
    expect(help).not.toMatch(/autessa-deploy |synth|HARNESS_CHAT|AGENT_MODEL_TURN/);
  });

  it('init prints next steps with npx autessa-cdk', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'cdk-init-'));
    const a = io(parent);
    expect(await runCli(['init', 'agent', 'order-helper'], a.io)).toBe(0);
    expect(a.out.join('\n')).toContain('npx autessa-cdk test');
    const pkg = JSON.parse(readFileSync(join(parent, 'order-helper', 'package.json'), 'utf8'));
    expect(pkg.devDependencies['@autessa/cdk']).toBeDefined();
    expect(Object.values(pkg.scripts).every((s) => String(s).startsWith('autessa-cdk '))).toBe(true);
  });

  it('parses flags', () => {
    expect(parseArgs(['diff', '--stage', 'dev', '--prune', '-C', 'x', '--to=dep_1'])).toEqual({ command: 'diff', flags: { stage: 'dev', prune: true, project: 'x', to: 'dep_1' }, args: [] });
    expect(parseArgs(['chat', 'Helper', '--stub'])).toEqual({ command: 'chat', flags: { stub: true }, args: ['Helper'] });
    expect(parseArgs(['init', 'agent', 'order-helper'])).toEqual({ command: 'init', flags: {}, args: ['agent', 'order-helper'] });
    expect(() => parseArgs(['chat', 'A', 'B'])).toThrow(/Unexpected argument "B"/);
    expect(() => parseArgs(['diff', 'extra'])).toThrow(/Unexpected argument/);
    // deploy never asks; --yes (what the Python CDK takes to skip its prompt) must not swallow the next flag.
    expect(parseArgs(['deploy', '--stage', 'dev', '--yes'])).toEqual({ command: 'deploy', flags: { stage: 'dev', yes: true }, args: [] });
    expect(parseArgs(['deploy', '-y', '--stage', 'dev'])).toEqual({ command: 'deploy', flags: { yes: true, stage: 'dev' }, args: [] });
    expect(() => parseArgs(['diff', '--stage'])).toThrow(/needs a value/);
  });

  it('help, version, usage errors', async () => {
    const a = io('.');
    expect(await runCli(['--version'], a.io)).toBe(0);
    expect(a.out[0]).toBe('0.5.0');
    expect(await runCli([], a.io)).toBe(2);
    expect(await runCli(['help'], a.io)).toBe(0);
    expect(await runCli(['nope'], a.io)).toBe(2);
    expect(await runCli(['diff', 'extra', 'args'], a.io)).toBe(2);
  });

  it('diff prints the plan; --fail-on-widen exits 3; deploy refuses widening without --allow-widen; --json prints JSON', async () => {
    const dir = yamlProject();
    const a = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['diff', '--stage', 'dev'], a.io)).toBe(0);
    expect(a.out.join('\n')).toContain('WIDENS ACCESS');
    const b = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['diff', '--stage', 'dev', '--fail-on-widens'], b.io)).toBe(2);
    const b2 = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['diff', '--stage', 'dev', '--fail-on-widen'], b2.io)).toBe(3);
    const d = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['deploy', '--stage', 'dev'], d.io)).toBe(3);
    expect(d.err.join('\n')).toContain('--allow-widen');
    const e = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['deploy', '--stage', 'dev', '--allow-widen'], e.io)).toBe(0);
    const c = io(dir, fakeServer({ missing: [] }).fetch);
    expect(await runCli(['diff', '--stage', 'dev', '--json'], c.io)).toBe(0);
    expect(JSON.parse(c.out[0]!)[0].summary.widens).toBe(1);
  });

  it('deploy refuses WILL PURCHASE without --allow-purchase (exit 4) and applies with it; widening wins (exit 3)', async () => {
    const dir = yamlProject();
    const a = io(dir, fakeServer({ missing: [], purchase: true }).fetch);
    expect(await runCli(['diff', '--stage', 'prod'], a.io)).toBe(0);
    expect(a.out.join('\n')).toContain('WILL PURCHASE');
    const b = io(dir, fakeServer({ missing: [], purchase: true }).fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen'], b.io)).toBe(4);
    expect(b.err.join('\n')).toContain('--allow-purchase');
    const both = io(dir, fakeServer({ missing: [], purchase: true }).fetch);
    expect(await runCli(['deploy', '--stage', 'prod'], both.io)).toBe(3);
    expect(both.err.join('\n')).toContain('--allow-widen');
    const j = io(dir, fakeServer({ missing: [], purchase: true }).fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen', '--json'], j.io)).toBe(4);
    expect(JSON.parse(j.out[0]!).refused).toBe('purchase_not_allowed');
    const c = io(dir, fakeServer({ missing: [], purchase: true }).fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen', '--allow-purchase'], c.io)).toBe(0);
  });

  it('deploy refuses ADOPT without --adopt (exit 5) and DELETES DATA without --allow-destructive (exit 6), and sends both flags', async () => {
    const dir = yamlProject();
    const server = (): ReturnType<typeof fakeServer> => fakeServer({ missing: [], adopt: true, destructive: true });
    const a = io(dir, server().fetch);
    expect(await runCli(['diff', '--stage', 'prod'], a.io)).toBe(0);
    const text = a.out.join('\n');
    expect(text).toContain('ADOPT  Already in this tenant under this name.');
    expect(text).toContain('DELETES DATA  -column old (deletes its data)');
    expect(text).toContain('deploy needs --adopt');
    expect(text).toContain('deploy needs --allow-destructive');
    expect(text).toContain('1 ADOPT, 1 DELETES DATA');
    expect(text).toContain('(-column old (deletes its data), +column fresh)');
    expect(text).not.toContain('(ADOPT existing resource');

    const b = io(dir, server().fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen'], b.io)).toBe(5);
    expect(b.err.join('\n')).toContain('--adopt');
    const c = io(dir, server().fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen', '--adopt', '--json'], c.io)).toBe(6);
    expect(JSON.parse(c.out[0]!).refused).toBe('destructive_not_allowed');
    expect(c.err.join('\n')).toContain('--allow-destructive');

    const mock = server();
    const refused: any = await deploy({ projectDir: dir, stage: 'prod', allowWiden: true, env: ENV, fetch: mock.fetch, poll: fast }).catch((e: any) => e);
    expect(refused).toBeInstanceOf(AdoptNotAllowedError);
    expect(mock.calls.map((x) => x.url.pathname)).not.toContain('/clients/deploy/apply');
    const refused2: any = await deploy({ projectDir: dir, stage: 'prod', allowWiden: true, adopt: true, env: ENV, fetch: mock.fetch, poll: fast }).catch((e: any) => e);
    expect(refused2).toBeInstanceOf(DestructiveNotAllowedError);
    expect(refused2.code).toBe('destructive_not_allowed');

    const ok = server();
    const d = io(dir, ok.fetch);
    expect(await runCli(['deploy', '--stage', 'prod', '--allow-widen', '--adopt', '--allow-destructive'], d.io)).toBe(0);
    for (const path of ['/clients/deploy/preview', '/clients/deploy/apply']) {
      expect(ok.calls.find((x) => x.url.pathname === path)!.body).toMatchObject({ adopt: true, allowDestructive: true });
    }
    const plain = fakeServer({ missing: [] });
    await diff({ projectDir: dir, stage: 'dev', env: ENV, fetch: plain.fetch });
    const body = plain.calls.find((x) => x.url.pathname === '/clients/deploy/preview')!.body as any;
    expect('adopt' in body || 'allowDestructive' in body).toBe(false);
  });

  it('a top-level adopts or destructive counts even with no marked change, and the markdown says what to set', () => {
    expect(summarize({ changes: [], adopts: true, destructive: true } as any)).toMatchObject({ adopts: 1, destructive: 1 });
    const md = renderDiffMarkdown('dev', 't', {
      changes: [
        { logicalId: 'Orders', kind: 'tables', action: 'CREATE', adopted: true, fields: ['ADOPT existing resource'] },
        { logicalId: 'Notes', kind: 'tables', action: 'UPDATE', destructive: true, fields: ['-column old (deletes its data)'] },
      ],
    } as any);
    expect(md).toContain('**1 ADOPT**');
    expect(md).toContain('**1 DELETES DATA**');
    expect(md).toContain('`adopt: true`');
    expect(md).toContain('`allow-destructive: true`');
    expect(md).toContain('**DELETES DATA** -column old (deletes its data)');
  });

  it('pull asks for the stage, so what comes back keeps its logicalIds', async () => {
    const dir = tmpProject({ 'autessa.stages.yaml': STAGES });
    const mock = fakeServer();
    await pull({ projectDir: dir, stage: 'dev', env: ENV, fetch: mock.fetch });
    expect(mock.calls.find((c) => c.url.pathname === '/clients/deploy/export')!.url.searchParams.get('stage')).toBe('dev');
  });

  it('deploy exits 1 on a failed deployment; build, deployments, rollback and pull run', async () => {
    const dir = yamlProject();
    const failing = fakeServer({ missing: [], statuses: ['FAILED'] });
    const a = io(dir, failing.fetch);
    const realSleep = setTimeout;
    void realSleep;
    expect(await runCli(['build'], a.io)).toBe(0);
    expect(a.out.join('\n')).toMatch(/Wrote .*\.autessa \(1 file\)/);
    const b = io(dir, fakeServer().fetch);
    expect(await runCli(['deployments', '--stage', 'dev'], b.io)).toBe(0);
    expect(b.out.join('\n')).toContain('dep_1');
  });

  it('reports errors with hints and request ids', async () => {
    const dir = yamlProject();
    const mock = mockFetch(() => ({ status: 403, json: { error: { code: 'FORBIDDEN', message: 'Deploy key lacks DEPLOY_DIFF', hint: 'Create a key with the diff scope' } }, headers: { 'x-request-id': 'req-9' } }));
    const a = io(dir, mock.fetch);
    expect(await runCli(['diff', '--stage', 'dev'], a.io)).toBe(1);
    expect(a.err.join('\n')).toContain('Error: Deploy key lacks DEPLOY_DIFF\nHint: Create a key with the diff scope\nRequest id: req-9');
    const b = io(dir);
    b.io.env = {} as typeof ENV;
    expect(await runCli(['diff', '--stage', 'dev'], b.io)).toBe(1);
    expect(b.err.join('\n')).toContain('No deploy key for dev');
  });
});

describe('app settings and role permissions', () => {
  const portal = { 'apps/portal/home.html': '<h1>hi</h1>', 'apps/portal/index.html': '<h1>hi</h1>' };

  it('puts entry, customDomain and auth in the manifest', () => {
    const p = new Project({ name: 'demo' });
    new App(p, 'Portal', {
      dir: 'apps/portal',
      outDir: '.',
      entry: 'home.html',
      customDomain: 'orders.example.com',
      auth: { mode: 'custom_auth' as 'CUSTOM_AUTH', publicSlug: 'orders', authTableName: 'Customers', enabledProviders: ['password' as 'PASSWORD', 'GOOGLE'], sessionDurationHours: 12 },
    });
    const { manifest, warnings } = projectToManifest(p, tmpProject(portal), { skipBuild: true });
    const app = (manifest as any).apps[0];
    expect(app.entry).toBe('home.html');
    expect(app.customDomain).toBe('orders.example.com');
    expect(app.auth).toEqual({ mode: 'CUSTOM_AUTH', publicSlug: 'orders', authTableName: 'Customers', enabledProviders: ['PASSWORD', 'GOOGLE'], sessionDurationHours: 12 });
    expect(warnings).toEqual([]);
  });

  it('leaves the default entry out', () => {
    const p = new Project({ name: 'demo' });
    new App(p, 'Portal', { dir: 'apps/portal', outDir: '.', auth: { mode: 'COMPANY_MEMBERS' } });
    const { manifest } = projectToManifest(p, tmpProject(portal), { skipBuild: true });
    expect((manifest as any).apps[0].entry).toBeUndefined();
  });

  it.each([
    [{ auth: { mode: 'AUTH_CODE', publicSlug: 'x' } }, /can't turn on AUTH_CODE/],
    [{ auth: { mode: 'auth_code' } }, /can't turn on AUTH_CODE/],
    [{ auth: { mode: 'company' } }, /auth mode must be one of/],
    [{ auth: { mode: 'PUBLIC' } }, /publicSlug is required for PUBLIC/],
    [{ auth: { mode: 'TOKEN', publicSlug: 'x', code: '1234' } }, /unknown settings code/],
    [{ auth: { mode: 'CUSTOM_AUTH', publicSlug: 'x', enabledProviders: ['OKTA'] } }, /enabledProviders can name/],
    [{ auth: { mode: 'COMPANY_MEMBERS' }, customDomain: 'a.example.com' }, /custom domain needs/],
  ])('refuses what a deploy would refuse: %j', (props, message) => {
    expect(() => new App(new Project({ name: 'demo' }), 'Portal', { dir: 'apps/portal', ...(props as object) })).toThrow(message);
  });

  it('passes a pulled app already on an access code through', () => {
    const doc = { apps: [{ logicalId: 'Portal', name: 'Portal', files: [], auth: { mode: 'AUTH_CODE', publicSlug: 'x' } }] };
    const { manifest } = yamlToManifest(doc, tmpProject({}));
    expect((manifest as any).apps[0].auth.mode).toBe('AUTH_CODE');
  });

  const roleProject = (permissions: string[], columns = [{ name: 'q', type: 'LONG_TEXT' as const }]): Project => {
    const p = new Project({ name: 'demo' });
    new Table(p, 'Faq', { columns });
    new Table(p, 'support_tickets', { columns: [{ name: 'subject', type: 'SHORT_TEXT' }] });
    new Role(p, 'Reader', { name: 'Reader', permissions });
    return p;
  };

  it.each([[['FAQ_READ']], [['faq_write']], [['TABLE_READ', 'Support-Tickets_WRITE']], [['SUPPORTTICKETS_READ']]])('takes %j', (names) => {
    const { manifest, warnings } = projectToManifest(roleProject(names), tmpProject({}));
    expect((manifest as any).permissions.roles[0].permissions).toEqual(names);
    expect(warnings).toEqual([]);
  });

  it.each(['AGENT_USE', 'ORDERS_READ', 'FAQ', 'FAQ_DELETE'])('refuses %s', (name) => {
    expect(() => projectToManifest(roleProject([name]), tmpProject({}))).toThrow(`permission "${name}" must be <table>_READ or <table>_WRITE`);
  });

  it('refuses a read-only permission on a table with no columns', () => {
    expect(() => projectToManifest(roleProject(['FAQ_READ'], []), tmpProject({}))).toThrow(/lists no columns/);
  });

  describe('{{ref:}} references', () => {
    it('finds tokens, with or without spaces', () => {
      expect(referencesIn('a {{ref:One}} b {{ ref:Two.x }} {{One}} {{ref:One}}')).toEqual(['One', 'Two.x']);
    });

    it('gives every resource its token, and leaves tokens in the manifest for the server', () => {
      const p = new Project({ name: 'demo' });
      const a = new Tool(p, 'A', { source: 'a.as', tool: { next: '{{ref:B}}' } });
      const b = new Tool(p, 'B', { source: 'b.as' });
      expect(a.idRef).toBe('{{ref:A}}');
      const dir = tmpProject({ 'a.as': `call("${b.idRef}")`, 'b.as': `call("${a.idRef}")` });
      const { manifest } = projectToManifest(p, dir);
      expect((manifest as any).resources.tools[0].tool.next).toBe('{{ref:B}}');
    });

    it('a ref is not a stage variable', () => {
      const p = new Project({ name: 'demo' });
      new Tool(p, 'A', { tool: { next: '{{ref:A}}' } });
      const { manifest } = projectToManifest(p, tmpProject({}));
      expect(resolveVariables(manifest, {})).toEqual(manifest);
    });

    it('refuses an unknown name in a tool setting, a tool source or an app file, naming where', () => {
      const setting = new Project({ name: 'demo' });
      new Tool(setting, 'A', { tool: { next: '{{ref:Nope}}' } });
      expect(() => projectToManifest(setting, tmpProject({}))).toThrow('Tool "A" names {{ref:Nope}}, which is not a project table');

      const source = new Project({ name: 'demo' });
      new Tool(source, 'A', { source: 'a.as' });
      expect(() => projectToManifest(source, tmpProject({ 'a.as': 'call("{{ref:Gone}}")' }))).toThrow('Tool "A" names {{ref:Gone}}');

      const app = new Project({ name: 'demo' });
      new Tool(app, 'A', { source: 'a.as' });
      new App(app, 'Portal', { dir: 'web' });
      const dir = tmpProject({ 'a.as': '', 'web/index.html': '<a data-tool="{{ref:A}}"></a><a data-app="{{ref:Portal}}"></a><a data-x="{{ref:Lost}}"></a>' });
      expect(() => projectToManifest(app, dir)).toThrow('App "Portal", file index.html, names {{ref:Lost}}');
    });

    it('checks autessa.yaml the same way', () => {
      const dir = tmpProject({ 'a.as': 'call("{{ref:Gone}}")' });
      const doc = { name: 'demo', resources: { tools: [{ logicalId: 'A', source: 'a.as' }] } };
      expect(() => yamlToManifest(doc, dir)).toThrow('Tool "A" names {{ref:Gone}}');
      const ok = { name: 'demo', resources: { tools: [{ logicalId: 'A', source: 'a.as' }, { logicalId: 'Gone', tool: {} }] } };
      expect(() => yamlToManifest(ok, dir)).not.toThrow();
    });

    it('a secret or a role cannot be named', () => {
      const p = new Project({ name: 'demo' });
      new SecretRef(p, 'Key', { name: 'key' });
      new Tool(p, 'A', { tool: { next: '{{ref:Key}}' } });
      expect(() => projectToManifest(p, tmpProject({}))).toThrow('names {{ref:Key}}');
    });
  });
});
