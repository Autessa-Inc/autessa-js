import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { Project, ROW_SHARED, Role, Table, projectToManifest } from '../src/internal';
import { REDACTED, Store, normalizePredicate, resolveAccess, tableDefOf, type Identity, type TablePolicy } from '../src/harness/core/db';

const person = (id: string, teams: string[] = []): Identity => ({
  kind: 'USER', roles: ['Staff'], id, email: `${id}@example.test`, teams, companyRoles: [], appUserId: null, isAppUser: false,
});

describe('rowShares on a table', () => {
  it('goes into the schema, and a role can limit the table to the rows shared with each person', () => {
    const p = new Project({ name: 'rs' });
    const staff = new Role(p, 'Staff', { name: 'Staff' });
    new Table(p, 'Requests', {
      columns: [{ name: 'request_id', type: 'SHORT_TEXT', indexed: true }, { name: 'title', type: 'SHORT_TEXT' }],
      rowShares: { group: 'app:request', groupColumn: 'request_id' },
      rowLevelSecurity: { shared: { operations: ['READ', 'WRITE'], predicate: ROW_SHARED, roles: [staff] } },
    });
    const m = projectToManifest(p, tmpdir()).manifest as any;
    expect(m.resources.tables[0].schema.rowShares).toEqual({ group: 'app:request', groupColumn: 'request_id' });
    expect(m.permissions.rowLevelSecurity[0].rowPredicate).toEqual({ kind: 'ROW_SHARE' });
  });

  it('refuses a bad setting', () => {
    const cols = [{ name: 'k', type: 'SHORT_TEXT' as const }, { name: 'secret', type: 'SHORT_TEXT' as const, masked: true }, { name: 'n', type: 'FLOAT' as const },
      { name: 'ok', type: 'SHORT_TEXT' as const, indexed: true }, { name: 'long', type: 'LONG_TEXT' as const }];
    const table = (rowShares: any) => () => new Table(new Project({ name: 'x' }), 'T', { columns: cols, rowShares });
    expect(table({ group: 'g' })).toThrow(/both group and groupColumn/);
    expect(table({ group: 'Bad Name', groupColumn: 'k' })).toThrow(/must be 1-100/);
    expect(table({ group: 'g', groupColumn: 'nope' })).toThrow(/is not a column/);
    expect(table({ group: 'g', groupColumn: 'n' })).toThrow(/must be SHORT_TEXT/);
    expect(table({ group: 'g', groupColumn: 'long' })).toThrow(/must be SHORT_TEXT/);
    expect(table({ group: 'g', groupColumn: 'k' })).toThrow(/must be indexed/);
    expect(table({ group: 'g', groupColumn: 'ok' })).not.toThrow();
    expect(table({ group: 'g', groupColumn: 'secret' })).toThrow(/can't be masked/);
    expect(table({})).not.toThrow();
    const p = new Project({ name: 'y' });
    const r = new Role(p, 'R', { name: 'R' });
    expect(() => new Table(p, 'T', { columns: cols, rowLevelSecurity: { s: { operations: ['READ'], predicate: ROW_SHARED, roles: [r] } } }))
      .toThrow(/needs rowShares/);
  });
});

describe('masked columns a role can write', () => {
  const build = (rules?: any[], permissions?: string[]) => {
    const p = new Project({ name: 'm' });
    const r = new Role(p, 'Reviewer', { name: 'Reviewer', ...(permissions ? { permissions } : {}) });
    new Table(p, 'Docs', {
      columns: [{ name: 'body', type: 'LONG_TEXT', masked: true }, { name: 'name', type: 'SHORT_TEXT' }],
      ...(rules ? { rowLevelSecurity: { all: { operations: ['READ', 'WRITE'], predicate: { column: 'name', operator: 'IS_NOT_NULL' }, columnRules: rules, roles: [r] } } } : {}),
    });
    return projectToManifest(p, tmpdir()).warnings.filter((w) => w.includes('masked column'));
  };

  it('warns when a role writes a masked column it reads masked', () => {
    expect(build([])).toEqual([expect.stringMatching(/Role Reviewer: .*"body" of table "Docs"/)]);
    expect(build(undefined, ['DOCS_WRITE'])).toHaveLength(1);
  });

  it('is quiet once each masked column is VISIBLE or not writable', () => {
    expect(build([{ columnName: 'body', visibility: 'VISIBLE' }])).toEqual([]);
    expect(build([{ columnName: 'body', writable: false }])).toEqual([]);
    expect(build(undefined, ['DOCS_READ'])).toEqual([]);
  });
});

describe('the local harness shares rows as the platform does', () => {
  const def = tableDefOf({ logicalId: 'Requests', schema: { tableName: 'Requests', rowShares: { group: 'app:request', groupColumn: 'request_id' },
    columnDefinitions: [{ columnName: 'request_id', columnType: 'SHORT_TEXT' }, { columnName: 'body', columnType: 'LONG_TEXT', masked: true }] } }, 'tb_1');
  const docs = tableDefOf({ logicalId: 'Docs', schema: { tableName: 'Docs', rowShares: { group: 'app:request', groupColumn: 'request_id' },
    columnDefinitions: [{ columnName: 'request_id', columnType: 'SHORT_TEXT' }] } }, 'tb_2');
  const policy = (table: string, visible = true): TablePolicy => ({
    table, rowPredicate: normalizePredicate({ kind: 'ROW_SHARE' }, 'test'),
    columnRules: visible && table === 'Requests' ? [{ columnName: 'body', visibility: 'VISIBLE', writable: true }] : [],
    writeCheck: 'SAME_AS_READ', writePredicate: null,
  });
  const store = (): Store => {
    const s = new Store(() => '2026-12-25T00:00:00Z', (x) => `#${x}`);
    s.add(def);
    s.add(docs);
    return s;
  };
  const access = (i: Identity, table = 'Requests', visible = true) => resolveAccess(i, [policy(table, visible)]);

  it('the writer of a new group sees it, in every table of the group, and nobody else does', () => {
    const s = store();
    const ana = person('ana');
    const row = s.insert(def, { request_id: 'R1', body: 'secret' }, access(ana));
    s.insert(docs, { request_id: 'R1' }, access(ana, 'Docs'));
    expect(s.scope(def, access(ana))).toEqual([row]);
    expect(s.scope(docs, access(ana, 'Docs'))).toHaveLength(1);
    expect(s.scope(def, access(person('ben')))).toEqual([]);
    expect(s.shares.filter((x) => x.kind === 'GROUP')).toHaveLength(1);
  });

  it('a team share reaches the team; a viewer reads but cannot change', () => {
    const s = store();
    const row = s.insert(def, { request_id: 'R1' }, access(person('ana')));
    s.shares.push({ id: 'x', kind: 'GROUP', group: 'app:request', key: 'R1', principalKey: 'T:Legal', role: 'VIEWER' });
    const ben = person('ben', ['Legal']);
    expect(s.scope(def, access(ben))).toEqual([row]);
    expect(() => s.update(def, row.id, { body: 'changed' }, access(ben))).toThrow(/no longer match/);
    s.shares.find((x) => x.id === 'x')!.role = 'EDITOR';
    expect(s.update(def, row.id, { body: 'changed' }, access(ben)).newRow.values['body']).toBe('changed');
  });

  it("joining a group someone else holds isn't possible by writing a row with its key", () => {
    const s = store();
    s.insert(def, { request_id: 'R1' }, access(person('ana')));
    expect(() => s.insert(def, { request_id: 'R1' }, access(person('eve')))).toThrow(/wouldn't be able to see it/);
    expect(s.shares).toHaveLength(1);
  });

  it('a row with no group key is shared on its own', () => {
    const s = store();
    const row = s.insert(def, { body: 'x' }, access(person('ana')));
    expect(s.shares).toEqual([expect.objectContaining({ kind: 'ROW', table: 'Requests', rowId: row.id, principalKey: 'U:ana', role: 'EDITOR' })]);
  });

  it('only people hold shares', () => {
    const app: Identity = { ...person('ana'), isAppUser: true };
    expect(() => store().insert(def, { request_id: 'R1' }, access(app))).toThrow(/wouldn't be able to see it/);
  });

  it('a masked column stays masked without a VISIBLE rule', () => {
    const s = store();
    const ana = person('ana');
    const row = s.insert(def, { request_id: 'R1', body: 'secret' }, access(ana));
    expect(s.present(def, row, access(ana, 'Requests', false))['body']).toEqual({ columnType: 'LONG_TEXT', textValue: REDACTED });
    expect(s.present(def, row, access(ana))['body']).toEqual(expect.objectContaining({ textValue: 'secret' }));
  });

  it('snapshots carry the shares', () => {
    const s = store();
    s.insert(def, { request_id: 'R1' }, access(person('ana')));
    const snap = s.dump();
    s.shares = [];
    s.restore(snap);
    expect(s.shares).toHaveLength(1);
  });
});

describe('autessa.autessadb.shares in the local harness', () => {
  const YAML = `metadata: { name: rs-harness }
resources:
  tables:
    - logicalId: Requests
      schema:
        tableName: Requests
        rowShares: { group: "app:request", groupColumn: request_id }
        columnDefinitions:
          - { columnName: request_id, columnType: SHORT_TEXT }
          - { columnName: title, columnType: SHORT_TEXT }
  tools:
    - { logicalId: Add, source: tools/add.as }
    - { logicalId: Mine, source: tools/mine.as }
    - { logicalId: Share, source: tools/share.as }
    - { logicalId: Unshare, source: tools/unshare.as }
permissions:
  roles:
    - logicalId: Staff
      name: staff
      tablePolicies:
        - { table: Requests, rowPredicate: { kind: ROW_SHARE }, writeCheck: SAME_AS_READ }
    - logicalId: Officer
      name: officer
      permissions: [REQUESTS_WRITE]
`;
  const TOOLS: Record<string, string> = {
    'add.as': `const r = autessa.autessadb.query.insert({ tableId: '{{ref:Requests}}', values: { request_id: { columnType: 'SHORT_TEXT', textValue: variables.get('key') } } });
response.setResponse(JSON.stringify(r));`,
    'mine.as': `const r = autessa.autessadb.query.getData({ tableId: '{{ref:Requests}}' });
response.setResponse(JSON.stringify({ n: r.data.rows.length }));`,
    'share.as': `const r = autessa.autessadb.shares.share({ tableId: '{{ref:Requests}}', groupKey: variables.get('key'), role: variables.get('role'),
  principals: [{ type: 'TEAM', teamName: variables.get('team') }] });
response.setResponse(JSON.stringify(r));`,
    'unshare.as': `const l = autessa.autessadb.shares.list({ tableId: '{{ref:Requests}}', groupKey: variables.get('key') });
const r = autessa.autessadb.shares.unshare({ tableId: '{{ref:Requests}}', shareId: l.data.shares[0].id });
response.setResponse(JSON.stringify(r));`,
  };

  it('shares a request with a team; viewers can not reshare; the officer can; the last editor stays', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { createHarness } = await import('../src/internal');
    const d = mkdtempSync(join(tmpdir(), 'autessa-rs-'));
    writeFileSync(join(d, 'autessa.yaml'), YAML);
    mkdirSync(join(d, 'tools'));
    for (const [f, src] of Object.entries(TOOLS)) writeFileSync(join(d, 'tools', f), src);
    const h = await createHarness({ projectDir: d });
    const ana = { role: 'Staff', user: { id: 'ana' } };
    const ben = { role: 'Staff', user: { id: 'ben' }, teams: ['Legal'] };
    const officer = { role: 'Officer', user: { id: 'olu' } };

    expect(h.run('Add', { key: 'R1' }, { as: ana }).json.ok).toBe(true);
    expect(h.run('Mine', {}, { as: ana }).json.n).toBe(1);
    expect(h.run('Mine', {}, { as: ben }).json.n).toBe(0);
    // Ben can't see it, so to him it doesn't exist.
    expect(h.run('Share', { key: 'R1', role: 'VIEWER', team: 'Legal' }, { as: ben }).json.status).toBe(404);
    expect(h.run('Share', { key: 'R1', role: 'VIEWER', team: 'Legal' }, { as: ana }).json.ok).toBe(true);
    expect(h.run('Mine', {}, { as: ben }).json.n).toBe(1);
    expect(h.run('Share', { key: 'R1', role: 'EDITOR', team: 'Legal' }, { as: ben }).json.status).toBe(403);
    expect(h.run('Share', { key: 'R1', role: 'EDITOR', team: 'Legal' }, { as: officer }).json.ok).toBe(true);
    // The first share listed is Ana's; Legal is also an editor now, so it can go.
    expect(h.run('Unshare', { key: 'R1' }, { as: ana }).json.ok).toBe(true);
    expect(h.run('Mine', {}, { as: ana }).json.n).toBe(0);
    expect(h.run('Unshare', { key: 'R1' }, { as: officer }).json.status).toBe(409);
    rmSync(d, { recursive: true, force: true });
  });
});
