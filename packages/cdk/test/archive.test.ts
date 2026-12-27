import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnalyticsTable, Archive, ChangeLog, Project, Table, projectToManifest } from '../src/internal';
import { checkManifest } from '../src/harness/core';

const dir = () => mkdtempSync(join(tmpdir(), 'autessa-archive-'));
const buildOf = (p: Project) => projectToManifest(p, dir()).manifest as any;
const codes = (m: unknown): string[] => checkManifest({ manifest: m, files: {}, localSecrets: null } as never).errors.map((x) => x.code);

function project() {
  const p = new Project({ name: 'audit' });
  const events = new Table(p, 'Events', { appendOnly: true, columns: [{ name: 'action', type: 'SHORT_TEXT' }] });
  const records = new Table(p, 'Records', { columns: [{ name: 'status', type: 'SHORT_TEXT' }] });
  const history = new ChangeLog(p, 'History', { table: records, columns: ['status'] });
  const eventsArchive = new AnalyticsTable(p, 'EventsArchive', {
    columns: [{ name: 'id', type: 'LONG' }, { name: 'created_at', type: 'TIMESTAMP' }, { name: 'action', type: 'STRING' }],
    partitionBy: [{ column: 'created_at', transform: 'DAY' }],
  });
  const historyArchive = new AnalyticsTable(p, 'HistoryArchive', {
    columns: [{ name: 'entry_id', type: 'LONG' }, { name: 'at', type: 'TIMESTAMPTZ' }, { name: 'after', type: 'JSON' }],
    partitionBy: [{ column: 'at', transform: 'DAY' }],
  });
  return { p, events, history, eventsArchive, historyArchive };
}

describe('Archive', () => {
  it('goes in resources.archives, with its source and analytics table by logicalId', () => {
    const { p, events, history, eventsArchive, historyArchive } = project();
    new Archive(p, 'EventsAudit', { source: { table: events }, analyticsTable: eventsArchive, hotDays: 90, archiveYears: 7 });
    new Archive(p, 'HistoryAudit', { source: { changeLog: history }, analyticsTable: historyArchive, partitionBy: 'day', hotDays: 30, archiveYears: 10, lock: 'COMPLIANCE' });
    const m = buildOf(p);
    expect(m.resources.archives).toEqual([
      { logicalId: 'EventsAudit', source: { table: 'Events' }, analyticsTable: 'EventsArchive', hotDays: 90, archiveYears: 7 },
      { logicalId: 'HistoryAudit', source: { changeLog: 'History' }, analyticsTable: 'HistoryArchive', partitionBy: 'day', hotDays: 30, archiveYears: 10, lock: 'COMPLIANCE' },
    ]);
    expect(codes(m)).toEqual([]);
  });

  it('refuses what the deploy API refuses', () => {
    const { p, events, history, eventsArchive } = project();
    const base = { analyticsTable: eventsArchive, hotDays: 90, archiveYears: 7 };
    expect(() => new Archive(p, 'A', { ...base, source: {} as never })).toThrow(/not both/);
    expect(() => new Archive(p, 'B', { ...base, source: { table: events, changeLog: history } as never })).toThrow(/not both/);
    expect(() => new Archive(p, 'C', { ...base, source: { table: events }, hotDays: 0 })).toThrow(/hotDays/);
    expect(() => new Archive(p, 'D', { ...base, source: { table: events }, archiveYears: 100 })).toThrow(/archiveYears/);
    expect(() => new Archive(p, 'E', { ...base, source: { table: events }, partitionBy: 'month' as never })).toThrow(/day/);
    expect(() => new Archive(p, 'F', { ...base, source: { table: events }, lock: 'LEGAL' as never })).toThrow(/lock/);
  });

  it('checks its references and one archive per analytics table', () => {
    const { p, events, eventsArchive } = project();
    new Archive(p, 'One', { source: { table: events }, analyticsTable: eventsArchive, hotDays: 90, archiveYears: 7 });
    new Archive(p, 'Two', { source: { changeLog: 'History' }, analyticsTable: eventsArchive, hotDays: 90, archiveYears: 7 });
    new Archive(p, 'Lost', { source: { changeLog: 'Events' }, analyticsTable: 'History', hotDays: 90, archiveYears: 7 });
    expect(codes(buildOf(p))).toEqual(expect.arrayContaining(['TWICE', 'BAD_REFERENCE']));
  });
});
