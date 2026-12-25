/**
 * Project teams: `Team` writes `permissions.teams`, `{ team }` principals name it by its name, and the build refuses
 * what the deploy API would. The same cases are in the Python and Java SDKs (TeamTest / test_team.py).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_CAPABILITIES, App, Grant, Project, Role, Table, Team, WorkQueue, createHarness, projectToManifest, renderDiff, yamlToManifest } from '../src/internal';
import { checkManifest } from '../src/harness/core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const build = (p: Project): any => projectToManifest(p, tmpdir()).manifest;

function support(): { p: Project; tickets: Table; leads: Team; agents: Team } {
  const p = new Project({ name: 'support-desk' });
  const tickets = new Table(p, 'Tickets', { columns: [{ name: 'subject', type: 'SHORT_TEXT' }] });
  const leads = new Team(p, 'tm_leads', { name: 'Support: Leads', description: 'Runs the desk', managedBy: 'tm_leads' });
  const agents = new Team(p, 'tm_agents', { name: 'Support: Agents', managedBy: leads });
  return { p, tickets, leads, agents };
}

describe('Team', () => {
  it('writes permissions.teams, and a team may manage itself', () => {
    const { p } = support();
    new Team(p, 'tm_guests', { name: 'Support: Guests', leads: ['ada@example.com'] });
    expect(build(p).permissions.teams).toEqual([
      { logicalId: 'tm_leads', name: 'Support: Leads', description: 'Runs the desk', managedBy: 'tm_leads' },
      { logicalId: 'tm_agents', name: 'Support: Agents', managedBy: 'tm_leads' },
      { logicalId: 'tm_guests', name: 'Support: Guests', leads: ['ada@example.com'] },
    ]);
  });

  it('is named by its name in role assignments and grants, and they depend on it', () => {
    const { p, tickets, agents } = support();
    const role = new Role(p, 'r_agent', { name: 'Support agent', assignments: [{ team: agents }, { team: 'tm_leads' }, { group: 'Company IT' }], permissions: ['Tickets_WRITE'] });
    const grant = new Grant(p, 'g_desk', { principal: { team: agents }, resource: tickets, level: 'VIEW' });
    const m = build(p);
    expect(m.permissions.roles[0].assignments).toEqual([
      { type: 'TEAM', name: 'Support: Agents' },
      { type: 'TEAM', name: 'Support: Leads' },
      { type: 'TEAM', name: 'Company IT' },
    ]);
    expect(m.permissions.grants).toEqual([{ resource: 'Tickets', principal: { type: 'TEAM', name: 'Support: Agents' }, level: 'VIEW' }]);
    expect(role.dependencies()).toEqual(['tm_agents', 'tm_leads']);
    expect(grant.dependencies()).toEqual(['Tickets', 'tm_agents']);
    expect(agents.dependencies()).toEqual(['tm_leads']);
    // Teams are applied by the deploy API itself, so they have no resourceDependencies entry.
    expect(m.resourceDependencies?.tm_agents).toBeUndefined();
  });

  it('refuses managedBy that is not a project team', () => {
    const p = new Project({ name: 'a' });
    new Role(p, 'r_x', { name: 'X' });
    new Team(p, 'tm_a', { name: 'A', managedBy: 'r_x' });
    expect(() => build(p)).toThrow(/managedBy names "r_x", which isn't a project team/);
    const q = new Project({ name: 'b' });
    new Team(q, 'tm_a', { name: 'A', managedBy: 'tm_missing' });
    expect(() => build(q)).toThrow(/"tm_missing", which is not in the project/);
  });

  it('refuses two teams with the same name', () => {
    const p = new Project({ name: 'a' });
    new Team(p, 'tm_a', { name: 'Support: Leads' });
    new Team(p, 'tm_b', { name: ' support: leads ' });
    expect(() => build(p)).toThrow(/Teams tm_a and tm_b are both named/);
  });

  it('needs a name, and a team principal must name a project Team', () => {
    const p = new Project({ name: 'a' });
    expect(() => new Team(p, 'tm_a', { name: ' ' })).toThrow(/needs a name/);
    const t = new Table(p, 'T', { columns: [{ name: 'x', type: 'SHORT_TEXT' }] });
    new Role(p, 'r_x', { name: 'X', assignments: [{ team: 'T' }] });
    expect(() => build(p)).toThrow(/names "T", which is not a project Team/);
    expect(() => new Grant(p, 'g', { principal: { team: '' }, resource: t, level: 'VIEW' })).toThrow(/needs a Team or its logicalId/);
    // A team given by logicalId may be declared after the role that names it.
    const q = new Project({ name: 'b' });
    new Role(q, 'r_x', { name: 'X', assignments: [{ team: 'tm_late' }] });
    new Team(q, 'tm_late', { name: 'Late', managedBy: 'tm_late' });
    expect(build(q).permissions.roles[0].assignments).toEqual([{ type: 'TEAM', name: 'Late' }]);
  });

  it('is checked the same way in autessa.yaml', () => {
    const doc = (teams: unknown[]) => ({ name: 'y', permissions: { teams } });
    expect((yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }]), tmpdir()).manifest as any).permissions.teams).toEqual([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }]);
    expect(() => yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_b' }]), tmpdir())).toThrow(/isn't a project team/);
    expect(() => yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }, { logicalId: 'tm_b', name: 'a', managedBy: 'tm_a' }]), tmpdir())).toThrow(/both named "a"/);
    expect(() => yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A' }, { logicalId: 'tm_a', name: 'B' }]), tmpdir())).toThrow(/Duplicate logicalId "tm_a"/);
  });

  it('local checks refuse the same, and a grant on a team', () => {
    const errors = (teams: unknown[], grants: unknown[] = []) =>
      checkManifest({ manifest: { schemaVersion: 2, permissions: { teams, grants } }, sources: {}, localSecrets: [], parse: () => '' }).errors.map((e: { message: string }) => e.message);
    expect(errors([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }])).toEqual([]);
    expect(errors([{ logicalId: 'tm_a', name: 'A', managedBy: 'nope' }]).join(' ')).toMatch(/isn't a project team/);
    expect(errors([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }, { logicalId: 'tm_b', name: 'A', managedBy: 'tm_a' }]).join(' ')).toMatch(/both named "A"/);
    expect(errors([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a' }], [{ resource: 'tm_a', principal: { type: 'COMPANY' }, level: 'VIEW' }]).join(' ')).toMatch(/not a project resource/);
  });

  it('diff shows team creates, updates and deletes', () => {
    const out = renderDiff('dev', 'tnDev01', {
      changes: [
        { kind: 'Team', logicalId: 'tm_leads', action: 'CREATE' },
        { kind: 'Team', logicalId: 'tm_agents', action: 'UPDATE', fields: ['managedBy'] },
        { kind: 'Team', logicalId: 'tm_old', action: 'DELETE' },
      ],
    } as never);
    expect(out).toMatch(/\+ create {2}Team {2}tm_leads/);
    expect(out).toMatch(/~ update {2}Team {2}tm_agents {3}\(managedBy\)/);
    expect(out).toMatch(/- delete {2}Team {2}tm_old/);
  });
});

const OPS_TEAMS = [
  { logicalId: 'tm_ops', name: 'Operations', leads: ['ada@example.com'], directory: { members: { departments: ['Operations'], titles: ['Dispatcher'] } } },
  { logicalId: 'tm_field', name: 'Field', directory: { members: { departments: ['Field Services'] }, leads: { titles: ['Field Supervisor'] } } },
];

describe('Team leads and directory rules', () => {
  it('writes leads and the directory rule', () => {
    const p = new Project({ name: 'ops' });
    new Team(p, 'tm_ops', { name: 'Operations', leads: ['ada@example.com'], directory: { members: { departments: ['Operations'], titles: ['Dispatcher'] } } });
    new Team(p, 'tm_field', { name: 'Field', directory: { members: { departments: ['Field Services'] }, leads: { titles: ['Field Supervisor'] } } });
    expect(build(p).permissions.teams).toEqual(OPS_TEAMS);
  });

  it('refuses a team nobody would run', () => {
    const p = new Project({ name: 'a' });
    new Team(p, 'tm_a', { name: 'A' });
    expect(() => build(p)).toThrow(/Team tm_a would have nobody to run it: give it leads \(company members' emails\), a managedBy team, or a directory rule with a leads side/);
    const q = new Project({ name: 'b' });
    new Team(q, 'tm_a', { name: 'A', directory: { members: { departments: ['Sales'] } } });
    expect(() => build(q)).toThrow(/would have nobody to run it/);
  });

  it('refuses leads that are not email addresses', () => {
    const p = new Project({ name: 'a' });
    new Team(p, 'tm_a', { name: 'A', leads: ['not-an-email'] });
    expect(() => build(p)).toThrow(/Team tm_a: leads lists "not-an-email", which isn't an email address/);
  });

  it('refuses a directory rule that names nothing', () => {
    const team = (directory: unknown): (() => unknown) => () => {
      const p = new Project({ name: 'a' });
      new Team(p, 'tm_a', { name: 'A', managedBy: 'tm_a', directory: directory as never });
      return build(p);
    };
    expect(team({})).toThrow(/Team tm_a: a directory rule needs at least one department or title, for members or for leads/);
    expect(team({ leads: {} })).toThrow(/Team tm_a: directory leads names no department or title/);
    expect(team({ members: { titles: [' '] } })).toThrow(/Team tm_a: directory members.titles has an empty value/);
    expect(team({ members: { departments: ['Ops', 'ops'] } })).toThrow(/Team tm_a: directory members.departments lists "ops" twice/);
  });

  it('is checked the same way in autessa.yaml', () => {
    const doc = (teams: unknown[]) => ({ name: 'y', permissions: { teams } });
    expect((yamlToManifest(doc(OPS_TEAMS), tmpdir()).manifest as any).permissions.teams).toEqual(OPS_TEAMS);
    expect(() => yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A' }]), tmpdir())).toThrow(/would have nobody to run it/);
    expect(() => yamlToManifest(doc([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a', directory: {} }]), tmpdir())).toThrow(/a directory rule needs at least one department or title/);
  });

  it('local checks refuse the same', () => {
    const errors = (teams: unknown[]) =>
      checkManifest({ manifest: { schemaVersion: 2, permissions: { teams } }, sources: {}, localSecrets: [], parse: () => '' }).errors.map((e: { message: string }) => e.message).join(' ');
    expect(errors(OPS_TEAMS)).toBe('');
    expect(errors([{ logicalId: 'tm_a', name: 'A' }])).toMatch(/would have nobody to run it/);
    expect(errors([{ logicalId: 'tm_a', name: 'A', leads: ['nope'] }])).toMatch(/leads lists "nope", which isn't an email address/);
    expect(errors([{ logicalId: 'tm_a', name: 'A', managedBy: 'tm_a', directory: {} }])).toMatch(/a directory rule needs at least one department or title/);
  });
});

describe('work queue grants', () => {
  const REFUSAL = 'A grant names work queue "q_jobs". Work queues have no sharing: anyone in the company may add work to one, and each item runs as the person who added it, so grant USE on the tools its items run instead.';

  it('are refused at build, in autessa.yaml and by local checks', () => {
    const p = new Project({ name: 'q' });
    const q = new WorkQueue(p, 'q_jobs');
    new Grant(p, 'g_jobs', { principal: { company: true }, resource: q, level: 'USE' });
    expect(() => build(p)).toThrow(REFUSAL);
    const doc = { name: 'y', resources: { workQueues: [{ logicalId: 'q_jobs', name: 'q_jobs' }] }, permissions: { grants: [{ resource: 'q_jobs', principal: { type: 'COMPANY' }, level: 'USE' }] } };
    expect(() => yamlToManifest(doc, tmpdir())).toThrow(REFUSAL);
    const errors = checkManifest({ manifest: { schemaVersion: 2, ...doc }, sources: {}, localSecrets: [], parse: () => '' }).errors.map((e: { message: string }) => e.message);
    expect(errors).toContain(REFUSAL);
  });
});

describe('App capabilities', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'autessa-caps-'));
    mkdirSync(join(dir, 'apps', 'portal'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'portal', 'index.html'), '<html></html>');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = (capabilities?: unknown): any => {
    const p = new Project({ name: 'c' });
    new App(p, 'Portal', { dir: 'apps/portal', ...(capabilities !== undefined ? { capabilities: capabilities as never } : {}) });
    return projectToManifest(p, dir, { skipBuild: true }).manifest.apps?.[0];
  };

  it('writes capabilities, and leaves them out when not given', () => {
    expect(app(['TEAM_MEMBERS', 'SHARING']).capabilities).toEqual(['TEAM_MEMBERS', 'SHARING']);
    expect(app().capabilities).toBeUndefined();
    expect(APP_CAPABILITIES).toEqual(['PERSONAL_CONNECTIONS', 'CONNECTORS', 'CONTENT', 'AUTOMATIONS', 'SHARING', 'MEMBERS', 'TEAM_MEMBERS', 'CREDENTIALS', 'APPS', 'PHONE']);
  });

  it('refuses an unknown capability or one listed twice, also in autessa.yaml', () => {
    expect(() => app(['ROOT'])).toThrow(/App Portal: "ROOT" is not an app capability/);
    expect(() => app(['SHARING', 'SHARING'])).toThrow(/App Portal: capabilities lists SHARING twice/);
    const doc = (capabilities: unknown) => ({ name: 'y', apps: [{ logicalId: 'Portal', capabilities }] });
    expect((yamlToManifest(doc(['PHONE']), tmpdir()).manifest as any).apps[0].capabilities).toEqual(['PHONE']);
    expect(() => yamlToManifest(doc(['ROOT']), tmpdir())).toThrow(/"ROOT" is not an app capability/);
  });
});

describe('local harness', () => {
  it('gives a team member the roles assigned to the team', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'autessa-teams-'));
    mkdirSync(join(dir, 'tools'));
    writeFileSync(
      join(dir, 'tools', 'save.as'),
      `response.setResponse(tools.invokeById('{{ref:Update}}', JSON.stringify({ rowId: 1, values: { subject: { columnType: 'SHORT_TEXT', textValue: 'hi' } } })));`,
    );
    const src = join(__dirname, '..', 'src', 'index.ts').split('\\').join('/');
    writeFileSync(
      join(dir, 'autessa.config.ts'),
      `import { Project, Role, Table, Team, Tool } from '${src}';
const p = new Project({ name: 'teams' });
const tickets = new Table(p, 'Tickets', { columns: [{ name: 'subject', type: 'SHORT_TEXT' }] });
const leads = new Team(p, 'tm_leads', { name: 'Support: Leads', managedBy: 'tm_leads' });
const agents = new Team(p, 'tm_agents', { name: 'Support: Agents', managedBy: leads });
new Role(p, 'r_reader', { name: 'Reader', assignments: [{ team: agents }], permissions: ['Tickets_READ'] });
new Tool(p, 'Update', { tool: { toolConfig: { toolType: 'AUTESSADB_UPDATE', config: { tableId: tickets.idRef, rowId: '@@{rowId}', values: '@@{values}' } } } });
new Tool(p, 'Save', { source: 'tools/save.as' });
export default p;
`,
    );
    const h = await createHarness({ projectDir: dir });
    h.table('Tickets').seed({ subject: 'first' });
    expect(h.backend.identityOf({ teams: ['Support: Agents'] }).roles).toEqual(['r_reader']);
    expect(h.backend.identityOf({ teams: ['tm_agents'] }).teams).toEqual(['Support: Agents']);
    expect(h.backend.identityOf({ teams: ['Support: Leads'] }).roles).toEqual([]);
    expect(h.run('Save', {}, { as: { teams: ['Support: Agents'] } }).response).toMatch(/read-only/);
    expect(h.run('Save', {}, { as: { teams: ['Support: Leads'] } }).response).not.toMatch(/read-only/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('puts a person on a team, or makes them a lead, by their directory department or title', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'autessa-teams-'));
    mkdirSync(join(dir, 'tools'));
    writeFileSync(
      join(dir, 'tools', 'save.as'),
      `response.setResponse(tools.invokeById('{{ref:Update}}', JSON.stringify({ rowId: 1, values: { subject: { columnType: 'SHORT_TEXT', textValue: 'hi' } } })));`,
    );
    const src = join(__dirname, '..', 'src', 'index.ts').split('\\').join('/');
    writeFileSync(
      join(dir, 'autessa.config.ts'),
      `import { Project, Role, Table, Team, Tool } from '${src}';
const p = new Project({ name: 'ops' });
const jobs = new Table(p, 'Jobs', { columns: [{ name: 'subject', type: 'SHORT_TEXT' }] });
new Team(p, 'tm_ops', { name: 'Operations', leads: ['ada@example.com'], directory: { members: { departments: ['Operations'], titles: ['Dispatcher'] } } });
new Team(p, 'tm_field', { name: 'Field', directory: { members: { departments: ['Field Services'] }, leads: { titles: ['Field Supervisor'] } } });
new Role(p, 'r_ops', { name: 'Ops', assignments: [{ team: 'tm_ops' }], permissions: ['Jobs_READ'] });
new Role(p, 'r_field', { name: 'Field', assignments: [{ team: 'tm_field' }], permissions: ['Jobs_READ'] });
new Tool(p, 'Update', { tool: { toolConfig: { toolType: 'AUTESSADB_UPDATE', config: { tableId: jobs.idRef, rowId: '@@{rowId}', values: '@@{values}' } } } });
new Tool(p, 'Save', { source: 'tools/save.as' });
export default p;
`,
    );
    const h = await createHarness({ projectDir: dir });
    h.table('Jobs').seed({ subject: 'first' });
    const save = (user: { department?: string; title?: string }) => String(h.run('Save', {}, { as: { user } }).response);
    expect(save({ department: ' operations ' })).toMatch(/read-only/);
    expect(save({ title: 'DISPATCHER' })).toMatch(/read-only/);
    expect(save({ department: 'Field Services' })).toMatch(/read-only/);
    expect(save({ title: 'Field Supervisor' })).toMatch(/read-only/);
    expect(save({ department: 'Sales', title: 'Rep' })).not.toMatch(/read-only/);
    // The identity the script sees: team names, and the teams whose leads side matches.
    expect(h.backend.identityOf({ user: { department: ' operations ' } }).teams).toEqual(['Operations']);
    expect(h.backend.identityOf({ user: { department: 'Field Services' } }).leadOf).toBeUndefined();
    expect(h.backend.identityOf({ user: { title: 'Field Supervisor' } })).toMatchObject({ teams: ['Field'], leadOf: ['Field'], roles: ['r_field'] });
    rmSync(dir, { recursive: true, force: true });
  });
});

