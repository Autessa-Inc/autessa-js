import { describe, expect, it } from 'vitest';
import { AutessaClient, AuthError, ValidationError } from '@autessa/core';
import { Rag, col, toWhereGroups, rowText } from '../src/index';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

const make = (mock: ReturnType<typeof mockFetch>) =>
  new Rag(new AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep }));

describe('Rag.search', () => {
  it('searches a table column and maps results to hits', async () => {
    const mock = mockFetch([
      { json: { results: [{ recordId: 7, score: 0.91, rank: 1, rowData: { answer: { columnType: 'LONG_TEXT', textValue: 'Refunds take 5 days.' }, topic: { columnType: 'SHORT_TEXT', textValue: 'refunds' } } }] } },
    ]);
    const { hits } = await make(mock).search({ table: 'tbl_faq', column: 'answer', query: 'how long do refunds take', topK: 3, scoreThreshold: 0.5 });
    expect(hits).toEqual([
      expect.objectContaining({ id: '7', score: 0.91, text: 'Refunds take 5 days.', source: 'table:tbl_faq' }),
    ]);
    const call = mock.calls[0]!;
    expect(call.url.pathname).toBe('/clients/autessadb/search');
    expect(call.url.searchParams.get('resourceId')).toBe('tbl_faq');
    expect(call.body).toEqual({ tableId: 'tbl_faq', query: 'how long do refunds take', columnName: 'answer', limit: 3, scoreThreshold: 0.5 });
  });

  it('searches a Drive with filters and maps results to hits', async () => {
    const mock = mockFetch([{ json: { results: [{ nodeId: '41', path: '/policies/refunds.pdf', page: 2, lineStart: 10, lineEnd: 14, score: 0.8, snippet: 'Refunds are issued...', source: 'semantic' }] } }]);
    const { hits } = await make(mock).search({ drive: 'drv_1', query: 'refunds', filters: { path: '/policies', mode: 'hybrid' } });
    expect(hits[0]).toEqual({
      id: '41:2:10',
      score: 0.8,
      text: 'Refunds are issued...',
      source: '/policies/refunds.pdf',
      metadata: expect.objectContaining({ nodeId: '41', page: 2, matchedBy: 'semantic' }),
    });
    expect(mock.calls[0]!.body).toEqual({ tableId: 'drv_1', query: 'refunds', topK: 10, path: '/policies', mode: 'hybrid' });
    expect(mock.calls[0]!.url.searchParams.get('resourceId')).toBe('drv_1');
  });

  it('rejects a search with neither table nor drive', async () => {
    await expect(make(mockFetch([])).search({ query: 'x' } as never)).rejects.toThrow(/table, column/);
  });

  it('maps the existing 401 Invalid API Key to AuthError with a hint', async () => {
    const err: any = await make(mockFetch([{ status: 401, json: { errors: ['Invalid API Key'] } }]))
      .search({ table: 't', column: 'c', query: 'q' })
      .catch((e: any) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect(err.hint).toBeTruthy();
  });

  it('400 {errors} for missing table permission becomes ValidationError', async () => {
    const r = make(mockFetch([{ status: 400, json: { errors: ['API key lacks READ on this table'] } }]));
    await expect(r.query('t').toArray()).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('Rag table operations', () => {
  it('query builds where-groups and follows nextCursor/hasMore', async () => {
    const mock = mockFetch([
      { json: { rows: [{ id: 1 }, { id: 2 }], nextCursor: 'c2', hasMore: true } },
      { json: { rows: [{ id: 3 }], nextCursor: null, hasMore: false } },
    ]);
    const rows = await make(mock).query('tbl_leads', { where: { status: 'new', score: { gte: 50 }, owner: null }, orderBy: { createdAt: 'desc' }, pageSize: 2 }).toArray();
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(mock.calls[0]!.body).toEqual({
      tableId: 'tbl_leads',
      whereGroups: [
        {
          logicalOperator: 'AND',
          conditions: [
            { columnName: 'status', operator: 'EQUALS', value: 'new' },
            { columnName: 'score', operator: 'GREATER_THAN_OR_EQUAL', value: 50 },
            { columnName: 'owner', operator: 'IS_NULL' },
          ],
        },
      ],
      orderBy: [{ columnName: 'createdAt', direction: 'DESC' }],
      pageSize: 2,
    });
    expect((mock.calls[1]!.body as any).cursor).toBe('c2');
  });

  it('toWhereGroups covers every operator and rejects unknown ones', () => {
    const g = toWhereGroups({ a: { in: [1, 2] }, b: { between: [1, 5] }, c: { icontains: 'x' }, d: { isNull: false } });
    expect(g[0]!.conditions!.map((c) => c.operator)).toEqual(['IN', 'BETWEEN', 'ICONTAINS', 'IS_NOT_NULL']);
    expect(toWhereGroups({})).toEqual([]);
    expect(() => toWhereGroups({ a: { nope: 1 } as never })).toThrow(/Unknown filter/);
  });

  it('getRow, insertRow, updateRow, indexRecord', async () => {
    const mock = mockFetch([
      { json: { row: { id: 5 } } },
      { json: { insertedId: 9 } },
      { json: { updatedId: 9 } },
      { json: { recordId: 9, vectorsCreated: 2 } },
    ]);
    const r = make(mock);
    expect((await r.getRow('t', 5))?.id).toBe(5);
    expect((await r.insertRow('t', { name: col.text('Ana'), age: col.int(41.7), vip: col.bool(true) })).insertedId).toBe(9);
    expect(mock.calls[1]!.body).toEqual({
      tableId: 't',
      values: {
        name: { columnType: 'SHORT_TEXT', textValue: 'Ana' },
        age: { columnType: 'INTEGER', integerValue: 41 },
        vip: { columnType: 'BOOLEAN', booleanValue: true },
      },
    });
    await r.updateRow('t', 9, { score: col.float(0.5) }, { deleteOrphanedFiles: true });
    expect(mock.calls[2]!.body).toMatchObject({ rowId: 9, deleteOrphanedFiles: true });
    expect((await r.indexRecord('t', 9)).vectorsCreated).toBe(2);
    expect(mock.calls.map((c) => c.url.pathname)).toEqual([
      '/clients/autessadb/get-single-row',
      '/clients/autessadb/insert',
      '/clients/autessadb/update',
      '/clients/autessadb/index-record',
    ]);
    expect(mock.calls.every((c) => c.url.searchParams.get('resourceId') === 't')).toBe(true);
  });

  it('col helpers and rowText', () => {
    expect(col.date(new Date('2026-01-02T00:00:00Z'))).toEqual({ columnType: 'DATETIME', textValue: '2026-01-02T00:00:00.000Z' });
    expect(col.select('a')).toEqual({ columnType: 'SINGLE_SELECT', textValue: 'a' });
    expect(col.multiSelect(['a', 'b'])).toEqual({ columnType: 'MULTI_SELECT', multiSelectValue: ['a', 'b'] });
    expect(rowText({ a: { columnType: 'SHORT_TEXT', textValue: 'x' }, b: { columnType: 'INTEGER', integerValue: 1 }, c: { columnType: 'LONG_TEXT', textValue: 'y' } })).toBe('x\ny');
    expect(rowText(undefined)).toBe('');
  });
});

describe('Drive', () => {
  it('ls and find paginate with the body cursor', async () => {
    const mock = mockFetch([
      { json: { items: [{ nodeId: '1', path: '/a' }], nextCursor: 'n', hasMore: true } },
      { json: { items: [{ nodeId: '2', path: '/b' }], hasMore: false } },
      { json: { items: [{ nodeId: '3', path: '/c.pdf' }], hasMore: false } },
    ]);
    const r = make(mock);
    expect(await r.drive.ls('drv', { path: '/' }).toArray()).toHaveLength(2);
    expect((mock.calls[1]!.body as any)).toEqual({ tableId: 'drv', path: '/', cursor: 'n' });
    expect((await r.drive.find('drv', { glob: '**/*.pdf' }).toArray())[0]!.path).toBe('/c.pdf');
  });

  it('grep, read, search, stat, downloadUrl', async () => {
    const mock = mockFetch([
      { json: { matches: [{ path: '/a.txt', line: 3, text: 'refund' }] } },
      { json: { text: 'hello', totalPages: 1 } },
      { json: { results: [] } },
      { json: { nodeId: '1', path: '/a.txt', effectiveRole: 'VIEWER' } },
      { json: { url: 'https://example.test/dl', expiresAt: '2026-01-01T00:00:00Z' } },
    ]);
    const d = make(mock).drive;
    expect((await d.grep('drv', 'refund', { caseInsensitive: true })).matches).toHaveLength(1);
    expect((await d.read('drv', { path: '/a.txt', lines: '1-20' })).text).toBe('hello');
    await d.search('drv', 'refund', { topK: 3 });
    expect((await d.stat('drv', { nodeId: 1 })).effectiveRole).toBe('VIEWER');
    expect((await d.downloadUrl('drv', { path: '/a.txt' })).url).toContain('https://');
    expect(mock.calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['grep', 'read', 'search', 'stat', 'download-url']);
    expect(mock.calls.every((c) => c.url.searchParams.get('resourceId') === 'drv')).toBe(true);
  });
});
