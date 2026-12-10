import {
  AutessaError,
  type AutessaClient,
  type ClientLike,
  type ColumnValue,
  type DriveDownloadUrlResponse,
  type DriveFindRequest,
  type DriveFindResponse,
  type DriveGrepRequest,
  type DriveGrepResponse,
  type DriveLsRequest,
  type DriveNode,
  type DriveReadRequest,
  type DriveReadResponse,
  type DriveSearchRequest,
  type DriveSearchResponse,
  type DriveStatResponse,
  type OrderBy,
  type Paginator,
  resolveClient,
  type TableGetRowResponse,
  type TableIndexRecordResponse,
  type TableInsertRowResponse,
  type TableRow,
  type TableSearchResponse,
  type TableUpdateRowResponse,
  type WhereCondition,
  type WhereGroup,
} from '@autessa/core';

export type { ColumnValue, TableRow, DriveNode, WhereCondition, WhereGroup } from '@autessa/core';

/** One search result, the same shape for tables and Drive. */
export interface Hit {
  id: string;
  score: number;
  text: string;
  /** Where the hit came from: `table:<tableId>` or the Drive file path. */
  source: string;
  metadata: Record<string, unknown>;
}

export interface SearchResult {
  hits: Hit[];
}

interface SearchBase {
  query: string;
  /** Maximum hits. Default 10. */
  topK?: number;
  signal?: AbortSignal;
}

/** Search a table's vectorized column. */
export interface TableSearch extends SearchBase {
  table: string;
  /** The vectorized column to search. */
  column: string;
  /** Drop hits scoring below this. */
  scoreThreshold?: number;
  /** Extra filters are not supported on table search; use `query()` for filtered reads. */
  filters?: never;
}

/** Search the files in a Drive. */
export interface DriveSearch extends SearchBase {
  drive: string;
  /** Narrow the search: folder path, glob, and search mode. */
  filters?: { path?: string; glob?: string; mode?: DriveSearchRequest['mode'] };
}

type Operator = WhereCondition['operator'];

/** `{ status: 'open', amount: { gt: 10 } }` style filters. */
export type FilterValue =
  | string
  | number
  | boolean
  | null
  | { eq?: unknown; ne?: unknown; gt?: unknown; gte?: unknown; lt?: unknown; lte?: unknown; like?: string; ilike?: string; contains?: string; icontains?: string; startsWith?: string; endsWith?: string; in?: unknown[]; notIn?: unknown[]; between?: [unknown, unknown]; isNull?: boolean };

export interface QueryOptions {
  /** Simple filters, ANDed together. */
  where?: Record<string, FilterValue>;
  /** Full control: groups of conditions (overrides `where`). */
  whereGroups?: WhereGroup[];
  groupsLogicalOperator?: 'AND' | 'OR';
  orderBy?: OrderBy[] | Record<string, 'ASC' | 'DESC' | 'asc' | 'desc'>;
  /** Rows per page (max 100). Default 50. */
  pageSize?: number;
}

const OPS: Record<string, Operator> = {
  eq: 'EQUALS',
  ne: 'NOT_EQUALS',
  gt: 'GREATER_THAN',
  gte: 'GREATER_THAN_OR_EQUAL',
  lt: 'LESS_THAN',
  lte: 'LESS_THAN_OR_EQUAL',
  like: 'LIKE',
  ilike: 'ILIKE',
  contains: 'CONTAINS',
  icontains: 'ICONTAINS',
  startsWith: 'STARTS_WITH',
  endsWith: 'ENDS_WITH',
  in: 'IN',
  notIn: 'NOT_IN',
  between: 'BETWEEN',
};

/** Turns `{ status: 'open', amount: { gt: 10 } }` into AutessaDB where-groups. */
export function toWhereGroups(where: Record<string, FilterValue>): WhereGroup[] {
  const conditions: WhereCondition[] = [];
  for (const [columnName, v] of Object.entries(where)) {
    if (v === null) {
      conditions.push({ columnName, operator: 'IS_NULL' });
    } else if (typeof v !== 'object') {
      conditions.push({ columnName, operator: 'EQUALS', value: v });
    } else {
      for (const [k, value] of Object.entries(v)) {
        if (value === undefined) continue;
        if (k === 'isNull') {
          conditions.push({ columnName, operator: value ? 'IS_NULL' : 'IS_NOT_NULL' });
          continue;
        }
        const operator = OPS[k];
        if (!operator) {
          throw new AutessaError({ status: 0, code: 'bad_filter', message: `Unknown filter "${k}" on column "${columnName}".` });
        }
        conditions.push({ columnName, operator, value });
      }
    }
  }
  return conditions.length ? [{ logicalOperator: 'AND', conditions }] : [];
}

/** Plain text of a row's columns (text columns only). */
export function rowText(row: Record<string, ColumnValue> | undefined, column?: string): string {
  if (!row) return '';
  if (column) return row[column]?.textValue ?? '';
  return Object.values(row)
    .map((c) => c?.textValue)
    .filter((t): t is string => typeof t === 'string' && t.length > 0)
    .join('\n');
}

/** Builds ColumnValue objects for inserts and updates. */
export const col = {
  text: (v: string, columnType: 'SHORT_TEXT' | 'LONG_TEXT' | 'ULTRA_LONG_TEXT' = 'SHORT_TEXT'): ColumnValue => ({ columnType, textValue: v }),
  int: (v: number): ColumnValue => ({ columnType: 'INTEGER', integerValue: Math.trunc(v) }),
  float: (v: number): ColumnValue => ({ columnType: 'FLOAT', floatValue: v }),
  bool: (v: boolean): ColumnValue => ({ columnType: 'BOOLEAN', booleanValue: v }),
  date: (v: Date | string): ColumnValue => ({ columnType: 'DATETIME', textValue: v instanceof Date ? v.toISOString() : v }),
  select: (v: string): ColumnValue => ({ columnType: 'SINGLE_SELECT', textValue: v }),
  multiSelect: (v: string[]): ColumnValue => ({ columnType: 'MULTI_SELECT', multiSelectValue: v }),
};

/** Drive operations (files in an AutessaDB Drive). `drive` is the Drive's table id. */
export class Drive {
  constructor(private readonly client: AutessaClient) {}

  /** Lists a folder, across pages. */
  ls(drive: string, options: Omit<DriveLsRequest, 'tableId' | 'cursor'> = {}): Paginator<DriveNode> {
    return this.client.paginate<DriveNode>(
      { method: 'POST', path: '/clients/autessadb-drive/ls', body: { tableId: drive, ...options } },
      { kind: 'bodyCursor', itemsKey: 'items' },
    );
  }

  /** Finds files by path, glob, name, type, size or date, across pages. */
  find(drive: string, options: Omit<DriveFindRequest, 'tableId' | 'cursor'> = {}): Paginator<DriveNode> {
    return this.client.paginate<DriveNode>(
      { method: 'POST', path: '/clients/autessadb-drive/find', body: { tableId: drive, ...options } },
      { kind: 'bodyCursor', itemsKey: 'items' },
    );
  }

  /** Searches file contents for a pattern (one page; pass `cursor` for the next). */
  grep(drive: string, pattern: string, options: Omit<DriveGrepRequest, 'tableId' | 'pattern'> = {}): Promise<DriveGrepResponse> {
    return this.client.post<DriveGrepResponse>('/clients/autessadb-drive/grep', { tableId: drive, pattern, ...options });
  }

  /** Reads a file's text by path or nodeId, optionally a page or line range. */
  read(drive: string, file: { path?: string; nodeId?: string | number } & Omit<DriveReadRequest, 'tableId' | 'path' | 'nodeId'>): Promise<DriveReadResponse> {
    return this.client.post<DriveReadResponse>('/clients/autessadb-drive/read', { tableId: drive, ...file });
  }

  /** Ranked search over file contents (raw response). */
  search(drive: string, query: string, options: Omit<DriveSearchRequest, 'tableId' | 'query'> = {}): Promise<DriveSearchResponse> {
    return this.client.post<DriveSearchResponse>('/clients/autessadb-drive/search', { tableId: drive, query, ...options });
  }

  /** File or folder details. */
  stat(drive: string, file: { path?: string; nodeId?: string | number }): Promise<DriveStatResponse> {
    return this.client.post<DriveStatResponse>('/clients/autessadb-drive/stat', { tableId: drive, ...file });
  }

  /** A short-lived download link. */
  downloadUrl(drive: string, file: { path?: string; nodeId?: string | number; version?: number }): Promise<DriveDownloadUrlResponse> {
    return this.client.post<DriveDownloadUrlResponse>('/clients/autessadb-drive/download-url', { tableId: drive, ...file });
  }
}

/**
 * Retrieval over AutessaDB tables and Drive.
 *
 *   const rag = new Rag();
 *   const { hits } = await rag.search({ drive: 'drv_123', query: 'refund policy', topK: 5 });
 */
export class Rag {
  readonly client: AutessaClient;
  readonly drive: Drive;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'rag');
    this.drive = new Drive(this.client);
  }

  /** Searches a table column or a Drive and returns hits in one shape. */
  async search(req: TableSearch | DriveSearch): Promise<SearchResult> {
    const topK = req.topK ?? 10;
    const extra = req.signal ? { signal: req.signal } : {};
    if ('table' in req) {
      const res = await this.client.post<TableSearchResponse>(
        '/clients/autessadb/search',
        {
          tableId: req.table,
          query: req.query,
          columnName: req.column,
          limit: topK,
          ...(req.scoreThreshold !== undefined ? { scoreThreshold: req.scoreThreshold } : {}),
        },
        extra,
      );
      return {
        hits: (res.results ?? []).map((r) => ({
          id: String(r.recordId ?? ''),
          score: r.score ?? 0,
          text: rowText(r.rowData, req.column) || rowText(r.rowData),
          source: `table:${req.table}`,
          metadata: {
            tableId: req.table,
            recordId: r.recordId,
            rank: r.rank,
            row: r.rowData,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          },
        })),
      };
    }
    if ('drive' in req) {
      const res = await this.client.post<DriveSearchResponse>(
        '/clients/autessadb-drive/search',
        { tableId: req.drive, query: req.query, topK, ...(req.filters ?? {}) },
        extra,
      );
      return {
        hits: (res.results ?? []).map((r) => ({
          id: `${r.nodeId ?? ''}:${r.page ?? 0}:${r.lineStart ?? 0}`,
          score: r.score ?? 0,
          text: r.snippet ?? '',
          source: r.path ?? '',
          metadata: {
            driveId: req.drive,
            nodeId: r.nodeId,
            path: r.path,
            page: r.page,
            lineStart: r.lineStart,
            lineEnd: r.lineEnd,
            matchedBy: r.source,
          },
        })),
      };
    }
    throw new AutessaError({ status: 0, code: 'bad_request', message: 'search() needs either { table, column } or { drive }.' });
  }

  /** Reads rows matching a filter, across pages. */
  query(table: string, options: QueryOptions = {}): Paginator<TableRow> {
    const whereGroups = options.whereGroups ?? (options.where ? toWhereGroups(options.where) : undefined);
    const orderBy = Array.isArray(options.orderBy)
      ? options.orderBy
      : options.orderBy
        ? Object.entries(options.orderBy).map(([columnName, d]) => ({ columnName, direction: d.toUpperCase() as 'ASC' | 'DESC' }))
        : undefined;
    return this.client.paginate<TableRow>(
      {
        method: 'POST',
        path: '/clients/autessadb/query',
        body: {
          tableId: table,
          ...(whereGroups ? { whereGroups } : {}),
          ...(options.groupsLogicalOperator ? { groupsLogicalOperator: options.groupsLogicalOperator } : {}),
          ...(orderBy ? { orderBy } : {}),
          pageSize: options.pageSize ?? 50,
        },
      },
      { kind: 'bodyCursor', itemsKey: 'rows' },
    );
  }

  /** One row by id. */
  async getRow(table: string, rowId: number): Promise<TableRow | undefined> {
    const res = await this.client.post<TableGetRowResponse>('/clients/autessadb/get-single-row', { tableId: table, rowId });
    return res.row;
  }

  /** Inserts a row. Build values with `col.text()`, `col.int()` and friends. */
  insertRow(table: string, values: Record<string, ColumnValue>): Promise<TableInsertRowResponse> {
    return this.client.post<TableInsertRowResponse>('/clients/autessadb/insert', { tableId: table, values });
  }

  updateRow(table: string, rowId: number, values: Record<string, ColumnValue>, options: { deleteOrphanedFiles?: boolean } = {}): Promise<TableUpdateRowResponse> {
    return this.client.post<TableUpdateRowResponse>('/clients/autessadb/update', { tableId: table, rowId, values, ...options });
  }

  /** Re-indexes one row for search now (instead of waiting for the background indexer). */
  indexRecord(table: string, rowId: number): Promise<TableIndexRecordResponse> {
    return this.client.post<TableIndexRecordResponse>('/clients/autessadb/index-record', { tableId: table, rowId });
  }
}
