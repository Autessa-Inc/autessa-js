import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsTable, App, Grant, Project, Role, projectToManifest, type AnalyticsTableProps } from '../src/internal';

const dir = () => mkdtempSync(join(tmpdir(), 'autessa-analytics-'));

describe('AnalyticsTable', () => {
  it('goes in the manifest as an ANALYTICS table, with its layout and nested columns', () => {
    const p = new Project({ name: 'guard' });
    new AnalyticsTable(p, 'WebEvents', {
      name: 'web_events',
      sqlName: 'web_events',
      columns: [
        { name: 'seen_at', type: 'TIMESTAMPTZ', nullable: false, sourceFormat: 'EPOCH_MILLIS' },
        { name: 'visitor', type: 'STRING', masked: true, pii: true, comment: 'Who asked' },
        { name: 'bytes', type: 'LONG', unit: 'bytes', synonyms: ['size'] },
        { name: 'cost', type: 'DECIMAL', precision: 12, scale: 4 },
        { name: 'client', type: 'STRUCT', fields: [{ name: 'ip', type: 'IP', sourceName: 'clientIp' }, { name: 'tags', type: 'ARRAY', elementType: { type: 'STRING' } }] },
        { name: 'headers', type: 'MAP', valueType: { type: 'STRING' }, sourceName: 'requestHeaders' },
      ],
      partitionBy: [{ column: 'seen_at', transform: 'DAY' }, { column: 'bytes', transform: 'BUCKET', width: 8 }],
      sortBy: [{ column: 'seen_at', direction: 'DESC' }],
    });
    expect((projectToManifest(p, dir()).manifest as any).resources.tables).toEqual([
      {
        logicalId: 'WebEvents',
        schema: {
          tableName: 'web_events',
          dbType: 'ANALYTICS',
          columnDefinitions: [
            { columnName: 'seen_at', columnType: 'DATETIME', required: true, analytics: { type: 'TIMESTAMPTZ', sourceFormat: 'EPOCH_MILLIS' } },
            { columnName: 'visitor', columnType: 'LONG_TEXT', columnComment: 'Who asked', masked: true, analytics: { type: 'STRING', pii: true } },
            { columnName: 'bytes', columnType: 'INTEGER', analytics: { type: 'LONG', unit: 'bytes', synonyms: ['size'] } },
            { columnName: 'cost', columnType: 'FLOAT', analytics: { type: 'DECIMAL', precision: 12, scale: 4 } },
            {
              columnName: 'client',
              columnType: 'LONG_TEXT',
              analytics: { type: 'STRUCT', fields: [{ name: 'ip', analytics: { type: 'IP' }, sourceName: 'clientIp' }, { name: 'tags', analytics: { type: 'ARRAY', elementType: { type: 'STRING' } } }] },
            },
            { columnName: 'headers', columnType: 'LONG_TEXT', analytics: { type: 'MAP', valueType: { type: 'STRING' }, sourceName: 'requestHeaders' } },
          ],
          analytics: {
            sqlName: 'web_events',
            partitionSpec: [{ column: 'seen_at', transform: 'DAY' }, { column: 'bytes', transform: 'BUCKET', width: 8 }],
            sortOrder: [{ column: 'seen_at', direction: 'DESC' }],
          },
        },
      },
    ]);
  });

  it('works in grants, app grants and row-level security', () => {
    const p = new Project({ name: 'guard' });
    const analyst = new Role(p, 'Analyst', { name: 'Analyst' });
    const t = new AnalyticsTable(p, 'Events', {
      columns: [{ name: 'team', type: 'STRING' }],
      rowLevelSecurity: { own: { operations: ['READ'], predicate: { column: 'team' }, roles: [analyst] } },
    });
    new Grant(p, 'Admins', { principal: { companyRole: 'Admin' }, resource: t, level: 'ADMIN' });
    new App(p, 'Console', { dir: 'app', grants: { tables: [{ table: t, operations: ['READ'] }] } });
    const root = dir();
    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'app', 'index.html'), '<!doctype html>');
    const m = projectToManifest(p, root).manifest as any;
    expect(m.permissions.rowLevelSecurity).toEqual([{ table: 'Events', role: 'Analyst', rowPredicate: { column: 'team' } }]);
    expect(m.permissions.grants[0].resource).toBe('Events');
    expect(m.apps[0].grants.tables).toEqual([{ table: 'Events', operations: ['READ'] }]);
  });

  const text = { name: 'a', type: 'STRING' } as const;
  it.each<[string, AnalyticsTableProps]>([
    ['at least one column', { columns: [] }],
    ['column "firstPacket" must use lowercase', { columns: [{ name: 'firstPacket', type: 'STRING' }] }],
    ['sqlName "Web-Events"', { columns: [text], sqlName: 'Web-Events' }],
    ['two columns named "a"', { columns: [text, text] }],
    ['only STRING columns can', { columns: [{ name: 'n', type: 'INT', masked: true }] }],
    ['at most two columns', { columns: [text], partitionBy: [{ column: 'a' }, { column: 'a' }, { column: 'a' }] }],
    ['needs a width', { columns: [text], partitionBy: [{ column: 'a', transform: 'BUCKET' }] }],
    ['sortBy column "b" is not a column', { columns: [text], sortBy: [{ column: 'b' }] }],
    ["partitionBy can't use the masked column", { columns: [{ ...text, masked: true }], partitionBy: [{ column: 'a' }] }],
  ])('refuses a bad definition: %s', (message, props) => {
    expect(() => new AnalyticsTable(new Project({ name: 'x' }), 'T', props)).toThrow(message);
  });
});
