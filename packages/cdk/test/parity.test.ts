/**
 * The same project gives the same manifest here as in the Java and Python SDKs. Each case is one of the Java SDK's
 * (ManifestParityTest, AutomationTest, PermissionsTest), with the same inputs and the same expected JSON.
 */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, App, ExternalConnector, FirewallPolicy, Grant, Manager, McpServer, PhoneNumber, Project, Role, ScheduledEvent, SecretRef, Table, Tool, Trigger, Webhook } from '../src/constructs';
import type { ColumnProps, RlsPolicyProps } from '../src/constructs';
import { projectToManifest, yamlToManifest } from '../src/build';

function tmp(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'autessa-parity-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const sha = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function manifest(p: Project, dir: string = tmp()): any {
  return projectToManifest(p, dir).manifest;
}

describe('managers, MCP servers, schedules and webhooks', () => {
  it('writes them as the Java SDK does', () => {
    const p = new Project({ name: 'support-desk' });
    const secret = new SecretRef(p, 'CrmToken', { name: 'crm-api-token' });
    const mcp = new McpServer(p, 'Docs', { url: 'https://mcp.example.test', authType: 'BEARER_TOKEN', authSecret: secret });
    const agent = new Agent(p, 'SupportAgent', { instructions: 'Help.', mcpServer: mcp });
    const desk = new Manager(p, 'Desk', { agents: [agent] });
    new ScheduledEvent(p, 'Nightly', { target: desk, config: { cron: '0 2 * * *', timeZone: 'UTC' } });
    new Webhook(p, 'Inbound', { target: agent });
    const r = manifest(p).resources;
    expect(r.mcpServers).toEqual([
      { logicalId: 'Docs', name: 'Docs', mcpServerUrl: 'https://mcp.example.test', authType: 'BEARER_TOKEN', authSecretRef: 'CrmToken' },
    ]);
    expect(r.agents[0].mcpServerRef).toBe('Docs');
    expect(r.agents[0].agent).not.toHaveProperty('agentType');
    // The deploy reads the manager's name and agents from `manager`; agentRefs only orders the deploy.
    expect(r.managers).toEqual([
      { logicalId: 'Desk', manager: { name: 'Desk', managerType: 'SIMPLE', agents: [{ agentId: 'SupportAgent' }] }, agentRefs: ['SupportAgent'] },
    ]);
    expect(r.scheduledEvents).toEqual([{ logicalId: 'Nightly', config: { cron: '0 2 * * *', timeZone: 'UTC' }, targetRef: 'Desk' }]);
    expect(r.webhooks).toEqual([{ logicalId: 'Inbound', config: {}, targetRef: 'SupportAgent' }]);
  });

  it('takes a manager name, instructions and other settings, and app grants name managers', () => {
    const p = new Project({ name: 'desk' });
    const a = new Agent(p, 'A', { instructions: 'Help.' });
    const m = new Manager(p, 'M', { name: 'Front desk', instructions: 'Route it.', manager: { maxIterations: 5 }, agents: [a] });
    new App(p, 'Portal', { dir: '.', auth: { mode: 'PUBLIC', publicSlug: 'desk' }, grants: { managers: [m] } });
    expect(m.settings()).toEqual({ name: 'Front desk', managerType: 'SIMPLE', instructions: 'Route it.', maxIterations: 5, agents: [{ agentId: 'A' }] });
    // A passthrough agents list is kept as it is.
    const own = new Manager(p, 'Own', { manager: { agents: [{ agentId: 'A', description: 'billing' }] }, agents: [a] });
    expect(own.settings()['agents']).toEqual([{ agentId: 'A', description: 'billing' }]);
  });

  it('refuses a manager with no agents', () => {
    const p = new Project({ name: 'bad' });
    expect(() => new Manager(p, 'Empty', { agents: [] })).toThrow(/at least one agent/);
  });
});

const STAFF_COLUMNS: ColumnProps[] = [
  { name: 'ownerEmail', type: 'SHORT_TEXT' },
  { name: 'salary', type: 'INTEGER' },
  { name: 'ssn', type: 'SHORT_TEXT' },
  { name: 'status', type: 'SHORT_TEXT' },
];

function staff(p: Project, rowLevelSecurity?: Record<string, RlsPolicyProps>): Table {
  return new Table(p, 'Staff', { columns: STAFF_COLUMNS, ...(rowLevelSecurity ? { rowLevelSecurity } : {}) });
}

describe('row-level security, roles and grants', () => {
  it('writes column rules and write checks', () => {
    const p = new Project({ name: 'hr' });
    const readers = new Role(p, 'Readers', { name: 'Readers', permissions: ['STAFF_READ'] });
    const editors = new Role(p, 'Editors', { name: 'Editors' });
    const managers = new Role(p, 'Managers', { name: 'Managers' });
    const own = { column: 'ownerEmail', equals: '{{principal.email}}' };
    staff(p, {
      read: {
        operations: ['READ'], predicate: own, roles: [readers],
        columnRules: [{ columnName: 'salary', visibility: 'HIDDEN' }, { columnName: 'ssn', visibility: 'MASKED', maskStrategy: 'LAST_FOUR' }],
      },
      edit: {
        operations: ['READ', 'WRITE'], predicate: own, roles: [editors],
        columnRules: [{ columnName: 'status', writable: false }, { columnName: 'created_at', writable: false }],
      },
      approve: {
        operations: ['READ', 'WRITE'], predicate: {}, roles: [managers],
        writePredicate: { column: 'status', equals: 'PENDING' },
        columnRules: [{ columnName: 'salary', visibility: 'VISIBLE', writable: true }],
      },
    });
    const rls = manifest(p).permissions.rowLevelSecurity;
    expect(rls[0]).toEqual({
      table: 'Staff', role: 'Readers', rowPredicate: { column: 'ownerEmail', equals: '{{principal.email}}' },
      columnRules: [{ columnName: 'salary', visibility: 'HIDDEN' }, { columnName: 'ssn', visibility: 'MASKED', maskStrategy: 'LAST_FOUR' }],
    });
    expect(rls[1].columnRules).toEqual([{ columnName: 'status', writable: false }, { columnName: 'created_at', writable: false }]);
    expect(rls[1].writeCheck).toBe('SAME_AS_READ');
    expect(rls[2].writeCheck).toBe('CUSTOM');
    expect(rls[2].writePredicate).toEqual({ column: 'status', equals: 'PENDING' });
    expect(rls[2].columnRules).toEqual([{ columnName: 'salary', visibility: 'VISIBLE', writable: true }]);
  });

  it('refuses what a deploy would', () => {
    const p = new Project({ name: 'hr' });
    staff(p, { none: { operations: ['READ'], predicate: {}, roles: [] } });
    expect(() => manifest(p)).toThrow(/at least one role/);
    const q = new Project({ name: 'hr' });
    const rq = new Role(q, 'R', { name: 'R' });
    expect(() => staff(q, { readOnlyCustom: { operations: ['READ'], predicate: {}, roles: [rq], writePredicate: {} } })).toThrow(/needs WRITE or DELETE/);
    const t = new Project({ name: 'hr' });
    const rt = new Role(t, 'R', { name: 'R' });
    staff(t, { one: { operations: ['READ'], predicate: {}, roles: [rt] }, two: { operations: ['READ'], predicate: {}, roles: [rt] } });
    expect(() => manifest(t)).toThrow(/two row-level security policies/);
    const u = new Project({ name: 'hr' });
    const ru = new Role(u, 'R', { name: 'R' });
    expect(() => staff(u, { typo: { operations: ['READ'], predicate: {}, roles: [ru], columnRules: [{ columnName: 'salry', visibility: 'HIDDEN' }] } })).toThrow(/"salry", which is not a column/);
  });

  it('takes role descriptions and assignments, company grants and project tags', () => {
    const p = new Project({ name: 'hr', tags: ['people', 'internal'] });
    const owner = p.variable('ownerEmail');
    const t = staff(p);
    new Role(p, 'Reviewers', {
      name: 'Reviewers', description: 'Reads every record', permissions: ['STAFF_READ'],
      assignments: [{ companyRole: 'Support team' }, { group: 'Reviewers' }, { member: owner.token }, { company: true }],
    });
    new Grant(p, 'Everyone', { principal: { company: true }, resource: t, level: 'VIEW' });
    const m = manifest(p);
    expect(m.permissions.roles[0]).toEqual({
      logicalId: 'Reviewers', name: 'Reviewers', description: 'Reads every record',
      assignments: [{ type: 'ROLE', name: 'Support team' }, { type: 'TEAM', name: 'Reviewers' }, { type: 'USER', email: '{{ownerEmail}}' }, { type: 'COMPANY' }],
      permissions: ['STAFF_READ'],
    });
    expect(m.permissions.grants[0]).toEqual({ resource: 'Staff', principal: { type: 'COMPANY' }, level: 'VIEW' });
    expect(m.metadata.tags).toEqual(['people', 'internal']);
  });
});

describe('apps', () => {
  const INDEX = '<!doctype html><title>Portal</title>';

  it('are published unless the project says not', () => {
    const dir = tmp({ 'apps/portal/index.html': INDEX });
    const p = new Project({ name: 'apps' });
    new App(p, 'Portal', { dir: 'apps/portal' });
    new App(p, 'Draft', { dir: 'apps/portal', description: 'Not live yet', publish: false, deleteMissingFiles: false });
    const apps = manifest(p, dir).apps;
    expect(apps[0]).toEqual({ logicalId: 'Portal', name: 'Portal', publish: true, files: [{ path: 'index.html', hash: sha(INDEX), size: 36 }] });
    expect(apps[0]).not.toHaveProperty('deleteMissingFiles');
    expect(apps[1].publish).toBe(false);
    expect(apps[1].deleteMissingFiles).toBe(false);
    expect(apps[1].description).toBe('Not live yet');

    // autessa.yaml apps are published by default too.
    const fromYaml = yamlToManifest({
      project: 'apps',
      apps: [{ logicalId: 'Portal', name: 'Portal', dir: 'apps/portal' }, { logicalId: 'Kept', name: 'Kept', dir: 'apps/portal', publish: false }],
    }, dir).manifest as any;
    expect(fromYaml.apps[0].publish).toBe(true);
    expect(fromYaml.apps[1].publish).toBe(false);
  });
});

describe('autessa.yaml sources', () => {
  it('a hashed source replaces a pulled sourceHash; with no source file the sourceHash is kept', () => {
    const text = 'type Order = { id: string }';
    const dir = tmp({ 'types/order.as': text });
    const stale = `sha256:${'0'.repeat(64)}`;
    const m = yamlToManifest({
      project: 'types',
      resources: { types: [{ logicalId: 'Order', source: 'types/order.as', sourceHash: stale }, { logicalId: 'Stored', sourceHash: stale }] },
    }, dir).manifest as any;
    expect(m.resources.types[0].source).toEqual({ path: 'types/order.as', hash: sha(text) });
    expect(m.resources.types[0]).not.toHaveProperty('sourceHash');
    expect(m.resources.types[1].sourceHash).toBe(stale);
  });
});

describe('external connectors', () => {
  const API_CALL = { toolConfig: { toolType: 'API_CALL', config: {} } };

  it('tools name the company\'s connections', () => {
    const p = new Project({ name: 'mail' });
    const inbox = new ExternalConnector(p, 'Inbox', { connectorType: 'gmail', connectorName: 'Support inbox' });
    const crm = new ExternalConnector(p, 'Crm', { connectorType: 'HUBSPOT' });
    new Tool(p, 'ReadMail', { tool: API_CALL, connectors: [inbox, crm] });
    const m = manifest(p);
    expect(m.resources.externalConnectors).toEqual([
      { logicalId: 'Inbox', connectorName: 'Support inbox', connectorType: 'GMAIL' },
      { logicalId: 'Crm', connectorType: 'HUBSPOT' },
    ]);
    expect(m.resources.tools[0].connectorRefs).toEqual(['Inbox', 'Crm']);
    expect(m.resourceDependencies).toBeUndefined();

    const none = new Project({ name: 'none' });
    new Tool(none, 'Plain', { tool: API_CALL, connectors: [] });
    expect(manifest(none).resources.tools[0]).not.toHaveProperty('connectorRefs');
  });

  it('still takes bare connector ids', () => {
    const p = new Project({ name: 'mail' });
    new Tool(p, 'ReadMail', { tool: API_CALL, connectors: ['Inbox'] });
    expect(manifest(p).resources.tools[0].connectorRefs).toEqual(['Inbox']);
  });

  it('refuses a connector with no type, or one that is not a type', () => {
    const p = new Project({ name: 'bad' });
    expect(() => new ExternalConnector(p, 'c', { connectorType: 'not a type' })).toThrow(/not a connector type/);
    expect(() => new ExternalConnector(p, 'NoType', {} as never)).toThrow(/needs a connectorType/);
  });
});

describe('table schemas', () => {
  it('are written as the other SDKs write them', () => {
    const p = new Project({ name: 'support-desk' });
    new Table(p, 'Faq', {
      columns: [
        { name: 'question', type: 'SHORT_TEXT', comment: 'What people ask' },
        { name: 'answer', type: 'LONG_TEXT', indexed: true },
        { name: 'ownerEmail', type: 'SHORT_TEXT', masked: true, sensitive: true },
      ],
      vectorize: ['answer'], knowledgeBase: true, tags: ['hr'], appendOnly: true,
    });
    expect(manifest(p).resources.tables[0].schema).toEqual({
      tableName: 'Faq', dbType: 'KNOWLEDGE_BASE',
      columnDefinitions: [
        { columnName: 'question', columnType: 'SHORT_TEXT', columnComment: 'What people ask' },
        { columnName: 'answer', columnType: 'LONG_TEXT', indexed: true, vectorizeField: true },
        { columnName: 'ownerEmail', columnType: 'SHORT_TEXT', masked: true, sensitive: true },
      ],
      tags: ['hr'], appendOnly: true,
    });
  });

  it('column defaults are the platform\'s typed values', () => {
    const p = new Project({ name: 'g' });
    new Table(p, 'T', {
      columns: [
        { name: 'a', type: 'INTEGER', default: 3, nullable: false },
        { name: 'b', type: 'FLOAT', default: '1.5' },
        { name: 'c', type: 'BOOLEAN', default: true },
        { name: 'd', type: 'MULTI_SELECT', options: ['x', 'y'], default: ['x'] },
        { name: 'e', type: 'SHORT_TEXT', default: 'new' },
        { name: 'f', type: 'SHORT_TEXT', default: { columnType: 'SHORT_TEXT', variableValue: '{{x}}' } },
      ],
    });
    const cols = manifest(p).resources.tables[0].schema.columnDefinitions;
    expect(cols[0]).toEqual({ columnName: 'a', columnType: 'INTEGER', required: true, defaultValue: { columnType: 'INTEGER', integerValue: 3 } });
    expect(cols[1].defaultValue.floatValue).toBe(1.5);
    expect(cols[2].defaultValue.booleanValue).toBe(true);
    expect(cols[3].defaultValue.multiSelectValue).toEqual(['x']);
    expect(cols[4].defaultValue.textValue).toBe('new');
    // A typed value is kept as it is.
    expect(cols[5].defaultValue).toEqual({ columnType: 'SHORT_TEXT', variableValue: '{{x}}' });

    const bad = new Project({ name: 'bad' });
    new Table(bad, 'T', { columns: [{ name: 'n', type: 'INTEGER', default: 'many' }] });
    expect(() => manifest(bad)).toThrow(/default many is not a number/);
    const half = new Project({ name: 'bad' });
    new Table(half, 'T', { columns: [{ name: 'n', type: 'INTEGER', default: '1.5' }] });
    expect(() => manifest(half)).toThrow(/not a number/);
    expect(() => new Table(new Project({ name: 'bad' }), 'T', { columns: [{ name: 'a', type: 'SHORT_TEXT' }], vectorize: ['b'] })).toThrow(/not a column/);
  });
});

describe('agents', () => {
  it('carry their name in the agent payload, where the deploy reads it', () => {
    const p = new Project({ name: 'desk' });
    new Agent(p, 'Helper', { name: 'Order helper', instructions: 'Help.' });
    new Agent(p, 'Bare');
    const agents = manifest(p).resources.agents;
    expect(agents[0]).toEqual({ logicalId: 'Helper', agent: { name: 'Order helper', agentInstructions: 'Help.', agentType: 'SIMPLE' } });
    expect(agents[1]).toEqual({ logicalId: 'Bare', agent: { name: 'Bare' } });
  });

  it('take greeting, voice and maxIterations as shorthand', () => {
    const p = new Project({ name: 'desk' });
    const a = new Agent(p, 'Caller', { greeting: 'Hi, this is the front desk.', voice: 'alloy', maxIterations: 4 });
    expect(a.settings()).toEqual({ greeting: 'Hi, this is the front desk.', voice: 'alloy', maxIterations: 4, agentType: 'SIMPLE' });
    expect(new Agent(p, 'Own', { maxIterations: 4, agent: { maxIterations: 9 } }).settings()).toMatchObject({ maxIterations: 9 });
    expect(() => new Agent(p, 'Zero', { maxIterations: 0 })).toThrow(/at least 1/);
  });
});

describe('automation refusals', () => {
  it('refuses what a deploy would', () => {
    const p = new Project({ name: 'bad' });
    const tool = new Tool(p, 't', { tool: { toolConfig: { toolType: 'API_CALL' } } });
    const t = new Table(p, 'T', { columns: [{ name: 'a', type: 'SHORT_TEXT' }] });
    expect(() => new ScheduledEvent(p, 'NoTarget', { config: { cron: '0 2 * * *' } } as never)).toThrow(/needs a target/);
    expect(() => new ScheduledEvent(p, 'NoSchedule', { target: tool, config: {} })).toThrow(/needs a schedule/);
    expect(() => new Webhook(p, 'NoHookTarget', {} as never)).toThrow(/needs a target/);
    expect(() => new McpServer(p, 'Ftp', { url: 'ftp://x' })).toThrow(/https:\/\/ or http:\/\//);
    expect(() => new McpServer(p, 'NoUrl', {} as never)).toThrow(/needs a url/);
    expect(new McpServer(p, 'PerStage', { url: '{{mcpUrl}}' }).props.url).toBe('{{mcpUrl}}');
    expect(() => new Trigger(p, 'Two', { table: t, type: 'ROW_INSERTED', action: { tool, updateDb: {} } as never })).toThrow(/one action/);
    expect(() => new Trigger(p, 'NoTable', { type: 'ROW_INSERTED', action: { updateDb: {} } } as never)).toThrow(/needs a table/);
    expect(() => new Trigger(p, 'NoEvent', { table: t, action: { updateDb: {} } })).toThrow(/needs a type/);
    const s = new Project({ name: 'bad' });
    new Trigger(s, 'Elsewhere', { table: t, type: 'ROW_INSERTED', action: { updateDb: {} } });
    expect(() => manifest(s)).toThrow(/not in the project/);
  });
});

describe('triggers', () => {
  it('deploy in their table\'s schema, with the ids the other SDKs give them', () => {
    const p = new Project({ name: 'trig' });
    const faq = new Table(p, 'Faq', { columns: [{ name: 'question', type: 'SHORT_TEXT' }] });
    const lookup = new Tool(p, 'LookupOrder', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
    const a = new Agent(p, 'A', { instructions: 'Help.' });
    const mgr = new Manager(p, 'M', { agents: [a] });
    new Trigger(p, 'OnNewFaq', { table: faq, type: 'ROW_INSERTED', action: { tool: lookup } });
    new Trigger(p, 'ToAgent', { table: faq, type: 'row_updated', action: { agent: a, config: { continueOnError: false } }, priority: 2 });
    new Trigger(p, 'ToManager', { table: faq, type: 'ROW_CHANGED', action: { manager: mgr, config: { managerExecutionRequest: { input: [] } } }, enabled: false });
    new Trigger(p, 'Stamp', { table: faq, condition: { event: 'UPDATE', columns: ['question'] }, action: { updateDb: { setColumns: { question: 'x' } } } });
    const m = manifest(p);
    const t = m.resources.tables[0];
    expect(t.triggerRefs).toEqual(['OnNewFaq', 'ToAgent', 'ToManager', 'Stamp']);
    const triggers = t.schema.dbTriggers;
    expect(triggers[0]).toEqual({
      triggerId: '65cc809c-e812-537d-a240-e0614ab5deb9', triggerName: 'OnNewFaq', triggerType: 'INVOKE_TOOL',
      condition: { event: 'INSERT' }, enabled: true, invokeToolActionConfig: { toolExecutionRequest: { toolId: 'LookupOrder' } },
    });
    expect(triggers[1].triggerId).toBe('d67edb1a-789b-53e6-a331-e6e814f807cf');
    expect(triggers[1].invokeAgentActionConfig).toEqual({ continueOnError: false, agentExecutionRequest: { agentId: 'A' } });
    expect(triggers[1].condition.event).toBe('UPDATE');
    expect(triggers[1].priority).toBe(2);
    expect(triggers[2].invokeManagerActionConfig).toEqual({ managerExecutionRequest: { input: [], managerId: 'M' } });
    expect(triggers[2].condition.event).toBe('ANY');
    expect(triggers[2].enabled).toBe(false);
    expect(triggers[3].triggerType).toBe('UPDATE_AUTESSADB');
    expect(triggers[3].condition.columns).toEqual(['question']);
    expect(triggers[3].updateDbActionConfig.setColumns.question).toBe('x');
    expect(m.resources).not.toHaveProperty('triggers');
  });
});

describe('resourceDependencies', () => {
  it('has the same edges, in the same order, as the Java SDK', () => {
    const dir = tmp({ 'tools/lookup-order.as': 'return 1;' });
    const p = new Project({ name: 'support-desk' });
    const secret = new SecretRef(p, 'CrmToken', { name: 'crm-api-token' });
    const support = new Role(p, 'SupportTeam', { name: 'Support team', permissions: ['TABLE_READ'] });
    const faq = new Table(p, 'Faq', {
      columns: [{ name: 'question', type: 'SHORT_TEXT' }, { name: 'ownerEmail', type: 'SHORT_TEXT' }],
      rowLevelSecurity: { ownRows: { operations: ['READ', 'WRITE'], predicate: { column: 'ownerEmail', equals: '{{principal.email}}' }, roles: [support] } },
    });
    const lookup = new Tool(p, 'LookupOrder', { source: 'tools/lookup-order.as', secrets: [secret] });
    const mcp = new McpServer(p, 'Docs', { url: 'https://mcp.example.test', authSecret: secret });
    const strict = new FirewallPolicy(p, 'Strict', { policy: { mode: 'ENFORCE' } });
    const agent = new Agent(p, 'SupportAgent', { instructions: 'Help.', tools: [lookup], table: faq, mcpServer: mcp, firewallPolicy: strict });
    const desk = new Manager(p, 'Desk', { agents: [agent] });
    new Trigger(p, 'OnNewFaq', { table: faq, type: 'ROW_INSERTED', action: { tool: lookup } });
    new ScheduledEvent(p, 'Nightly', { target: desk, config: { cron: '0 2 * * *' } });
    new Webhook(p, 'Inbound', { target: agent });
    new PhoneNumber(p, 'MainLine', { requirement: { areaCode: '206' }, routing: { agent } });
    new Grant(p, 'SupportCanEditFaq', { principal: { companyRole: 'Support team' }, resource: faq, level: 'EDIT' });
    expect(manifest(p, dir).resourceDependencies).toEqual({
      Faq: ['SupportTeam'], LookupOrder: ['CrmToken'], Docs: ['CrmToken'],
      SupportAgent: ['LookupOrder', 'Docs', 'Faq', 'Strict'], Desk: ['SupportAgent'], Nightly: ['Desk'],
      Inbound: ['SupportAgent'], MainLine: ['SupportAgent'],
    });
  });

  it('covers apps, phones and foreign keys', () => {
    const p = new Project({ name: 'phones' });
    const auth = new SecretRef(p, 'WsAuth', { name: 'ws-auth-token' });
    new PhoneNumber(p, 'Sales', { number: '+12065550100', routing: { externalAgent: { url: 'wss://agent.example.test/ws', mode: 'AUDIO', authSecret: auth } as never } });
    expect(manifest(p).resourceDependencies).toEqual({ Sales: ['WsAuth'] });

    const dir = tmp({ 'apps/portal/index.html': '<!doctype html>' });
    const fk = new Project({ name: 'fk' });
    const requests = new Table(fk, 'Requests', { columns: [{ name: 'title', type: 'SHORT_TEXT' }] });
    new Table(fk, 'Documents', { columns: [{ name: 'request_ref', type: 'INTEGER', references: requests }] });
    const helper = new Agent(fk, 'Helper', { instructions: 'Help.' });
    new App(fk, 'Portal', { dir: 'apps/portal', agents: [helper], tables: [requests], auth: { mode: 'PUBLIC', publicSlug: 'portal' }, grants: { tables: [{ table: requests, operations: ['READ'] }] } });
    const m = manifest(fk, dir);
    expect(m.resourceDependencies.Documents).toEqual(['Requests']);
    expect(m.resourceDependencies.Portal).toEqual(['Helper', 'Requests']);

    const dangling = new Project({ name: 'dangling' });
    new Table(dangling, 'Docs', { columns: [{ name: 'x', type: 'INTEGER', references: 'Missing' }] });
    expect(() => manifest(dangling)).toThrow(/not in the project/);
    const none = new Project({ name: 'none' });
    new Table(none, 'T', { columns: [{ name: 'a', type: 'SHORT_TEXT' }] });
    expect(manifest(none)).not.toHaveProperty('resourceDependencies');
  });
});
