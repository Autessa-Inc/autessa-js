/**
 * An in-memory AutessaDB: typed cells, filters, paging, append-only tables, masked columns and row
 * security, built from the manifest. Written without Node APIs, because the same code also runs
 * in the Java CDK's local sandbox.
 */

export type Json = any;
export type Row = { id: number; createdAt: string; updatedAt: string; values: Record<string, unknown> };

export interface ColumnDef {
  name: string;
  type: string;
  required: boolean;
  defaultValue: unknown;
  masked: boolean;
  options?: string[];
}

export interface TableDef {
  logicalId: string;
  id: string;
  name: string;
  columns: ColumnDef[];
  byName: Map<string, ColumnDef>;
  appendOnly: boolean;
  /** Row sharing (`schema.rowShares`): rows shared one by one, and by share group when `group` is set. */
  rowShares?: { group?: string; groupColumn?: string };
}

/** A share of one row, or of a share group, with one principal key (`U:<id>`, `T:<team>`, `C:company`). */
export interface RowShare {
  id: string;
  kind: 'ROW' | 'GROUP';
  table?: string;
  rowId?: unknown;
  group?: string;
  key?: string;
  principalKey: string;
  role: 'VIEWER' | 'EDITOR';
}

export interface Condition {
  columnName: string;
  operator: string;
  value?: unknown;
}

export interface Predicate {
  whereGroups: Array<{ logicalOperator?: string; conditions: Condition[] }>;
  groupsLogicalOperator?: string;
  /** The ROW_SHARE predicate: rows shared with these keys (bound to the caller), editors only when `write`. */
  rowShare?: { keys: string[]; write?: boolean };
}

export interface ColumnRule {
  columnName: string;
  /** Left out: a plain column reads as it is, a masked one stays masked. */
  visibility?: 'VISIBLE' | 'MASKED' | 'HIDDEN';
  maskStrategy?: string;
  writable: boolean;
}

export interface TablePolicy {
  table: string;
  rowPredicate: Predicate | null;
  columnRules: ColumnRule[];
  writeCheck: 'NONE' | 'SAME_AS_READ' | 'CUSTOM';
  writePredicate: Predicate | null;
}

export interface Identity {
  kind: 'OWNER' | 'SYSTEM' | 'USER' | 'ANONYMOUS';
  roles: string[];
  id: string | null;
  email: string | null;
  teams: string[];
  /** Project teams the person runs, by name: those whose directory rule's `leads` side matches them. */
  leadOf?: string[];
  companyRoles: string[];
  appUserId: number | string | null;
  isAppUser: boolean;
}

/** What one identity may do on one table. */
export interface Access {
  exempt: boolean;
  denyAll: boolean;
  /** Null means every row. Otherwise a row is in scope when any predicate matches. */
  rows: Predicate[] | null;
  columns: Map<string, ColumnRule>;
  preImage: Predicate[];
  postImage: Predicate[];
  checked: boolean;
  /** The person's share key (`U:<id>`), for sharing what they write into a row-sharing table. */
  writerKey?: string;
}

/** A refusal the platform returns as an error string on the tool's result. */
export class DbError extends Error {
  constructor(message: string, readonly code: string = 'DB_ERROR') {
    super(message);
  }
}

export const REDACTED = '••• masked';
export const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 500;
export const APPEND_ONLY_ERROR = 'This table is append-only: rows can be inserted and read but never updated or deleted.';
export const INSERT_OUT_OF_SCOPE = "You can't add this row because you wouldn't be able to see it.";
export const UPDATE_OUT_OF_SCOPE = "You can't save this change because the row would no longer match what you're allowed to change.";

const FILE_TYPES = new Set(['FILE', 'IMAGE', 'VIDEO', 'AUDIO']);
const RESERVED = ['id', 'created_at', 'updated_at'];

export function tableDefOf(raw: Json, id: string): TableDef {
  const schema = raw.schema ?? {};
  const rawColumns: Json[] = schema.columnDefinitions ?? raw.columns ?? [];
  const columns: ColumnDef[] = rawColumns.map((c) => {
    const d = c.defaultValue ?? c.default;
    const col: ColumnDef = {
      name: String(c.columnName ?? c.name),
      type: String(c.columnType ?? c.type ?? 'SHORT_TEXT'),
      required: c.required === true || c.nullable === false,
      defaultValue: d && typeof d === 'object' && !Array.isArray(d) ? cellValue(d) : d ?? null,
      masked: c.masked === true,
    };
    const options = c.allowedValues ?? c.options;
    if (Array.isArray(options)) col.options = options.map(String);
    return col;
  });
  return {
    logicalId: String(raw.logicalId),
    id,
    name: String(schema.tableName ?? raw.name ?? raw.logicalId),
    columns,
    byName: new Map(columns.map((c) => [c.name, c])),
    appendOnly: schema.appendOnly === true || raw.appendOnly === true,
    ...(schema.rowShares ? { rowShares: { group: schema.rowShares.group, groupColumn: schema.rowShares.groupColumn } } : {}),
  };
}

/** The value a cell holds, whichever field it is in. */
export function cellValue(c: Json): unknown {
  if (c === null || typeof c !== 'object') return c ?? null;
  for (const k of ['textValue', 'integerValue', 'floatValue', 'booleanValue', 'multiSelectValue', 'filePath']) {
    if (c[k] !== undefined && c[k] !== null) return c[k];
  }
  return null;
}

/** Checks a value against its column, the way a write does, and returns what is stored. */
export function coerce(table: TableDef, col: ColumnDef, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const bad = (want: string): DbError => new DbError(`Column '${col.name}' of ${table.logicalId} needs ${want}, got ${JSON.stringify(value)}.`, 'BAD_VALUE');
  if (col.type === 'INTEGER') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isInteger(n)) throw bad('a whole number');
    return n;
  }
  if (col.type === 'FLOAT') {
    const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw bad('a number');
    return n;
  }
  if (col.type === 'BOOLEAN') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw bad('true or false');
  }
  if (col.type === 'MULTI_SELECT') {
    const list = Array.isArray(value) ? value.map(String) : [String(value)];
    for (const v of list) if (col.options && !col.options.includes(v)) throw bad(`one of ${col.options.join(', ')}`);
    return list;
  }
  if (typeof value === 'object') throw bad('text');
  const text = String(value);
  if (col.type === 'SINGLE_SELECT' && col.options && !col.options.includes(text)) throw bad(`one of ${col.options.join(', ')}`);
  return text;
}

/** A stored value as a response cell. */
export function toCell(col: ColumnDef, value: unknown): Json {
  const cell: Json = { columnType: col.type };
  if (value === null || value === undefined) return cell;
  if (col.type === 'INTEGER') cell.integerValue = value;
  else if (col.type === 'FLOAT') cell.floatValue = value;
  else if (col.type === 'BOOLEAN') cell.booleanValue = value;
  else if (col.type === 'MULTI_SELECT') cell.multiSelectValue = value;
  else if (FILE_TYPES.has(col.type)) cell.filePath = value;
  else cell.textValue = value;
  return cell;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function likeRe(pattern: string, flags: string): RegExp {
  return new RegExp(`^${escapeRe(pattern).replace(/%/g, '[\\s\\S]*').replace(/_/g, '[\\s\\S]')}$`, flags);
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' || typeof b === 'number') {
    const x = Number(a);
    const y = Number(b);
    if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y;
  }
  const s = String(a);
  const t = String(b);
  return s < t ? -1 : s > t ? 1 : 0;
}

const same = (a: unknown, b: unknown): boolean => a === b || String(a) === String(b);

function reservedValue(row: Row, column: string): unknown {
  return column === 'id' ? row.id : column === 'created_at' ? row.createdAt : column === 'updated_at' ? row.updatedAt : row.values[column];
}

function matches(row: Row, table: TableDef, c: Condition): boolean {
  const v = reservedValue(row, c.columnName);
  const empty = v === null || v === undefined;
  const list = (): unknown[] => (Array.isArray(c.value) ? c.value : [c.value]);
  const any = (f: (x: unknown) => boolean): boolean => (Array.isArray(v) ? v.some(f) : f(v));
  switch (String(c.operator).toUpperCase()) {
    case 'EQUALS': return !empty && any((x) => same(x, c.value));
    case 'NOT_EQUALS': return !empty && !any((x) => same(x, c.value));
    case 'GREATER_THAN': return !empty && compare(v, c.value) > 0;
    case 'LESS_THAN': return !empty && compare(v, c.value) < 0;
    case 'GREATER_THAN_OR_EQUAL': return !empty && compare(v, c.value) >= 0;
    case 'LESS_THAN_OR_EQUAL': return !empty && compare(v, c.value) <= 0;
    case 'LIKE': return !empty && likeRe(String(c.value), '').test(String(v));
    case 'ILIKE': return !empty && likeRe(String(c.value), 'i').test(String(v));
    case 'CONTAINS': return !empty && String(v).includes(String(c.value));
    case 'STARTS_WITH': return !empty && String(v).startsWith(String(c.value));
    case 'ENDS_WITH': return !empty && String(v).endsWith(String(c.value));
    case 'ICONTAINS': return !empty && String(v).toLowerCase().includes(String(c.value).toLowerCase());
    case 'IN': return !empty && list().some((x) => any((y) => same(y, x)));
    case 'NOT_IN': return !empty && !list().some((x) => any((y) => same(y, x)));
    case 'BETWEEN': return !empty && compare(v, list()[0]) >= 0 && compare(v, list()[1]) <= 0;
    case 'IS_NULL': return empty;
    case 'IS_NOT_NULL': return !empty;
    default:
      throw new DbError(`Unknown operator "${c.operator}" on ${table.logicalId}.${c.columnName}.`, 'BAD_OPERATOR');
  }
}

export function rowMatches(row: Row, table: TableDef, p: Predicate): boolean {
  const groups = p.whereGroups ?? [];
  if (!groups.length) return true;
  const one = (g: Predicate['whereGroups'][number]): boolean => {
    const conds = g.conditions ?? [];
    if (!conds.length) return true;
    return String(g.logicalOperator ?? 'AND').toUpperCase() === 'OR' ? conds.some((c) => matches(row, table, c)) : conds.every((c) => matches(row, table, c));
  };
  return String(p.groupsLogicalOperator ?? 'AND').toUpperCase() === 'OR' ? groups.some(one) : groups.every(one);
}

/** A row predicate in any form a project may write it, as where-groups. Anything else is refused, never read as "all rows". */
export function normalizePredicate(p: Json, where: string): Predicate | null {
  if (p === null || p === undefined) return null;
  if (typeof p !== 'object') throw new DbError(`${where}: a row predicate must be an object.`, 'BAD_PREDICATE');
  if (p.kind === 'ROW_SHARE') return { whereGroups: [], rowShare: { keys: [] } };
  if (p.kind !== undefined) throw new DbError(`${where}: row predicate kind "${String(p.kind)}" isn't one a project can use.`, 'BAD_PREDICATE');
  if (p.whereGroups) return p.whereGroups.length ? (p as Predicate) : null;
  if (p.column === undefined) throw new DbError(`${where}: a row predicate needs column and equals (or whereGroups).`, 'BAD_PREDICATE');
  const condition: Condition = p.equals !== undefined ? { columnName: p.column, operator: 'EQUALS', value: p.equals } : { columnName: p.column, operator: String(p.operator ?? 'EQUALS'), value: p.value };
  return { whereGroups: [{ logicalOperator: 'AND', conditions: [condition] }] };
}

const PLACEHOLDERS: Record<string, (i: Identity) => unknown> = {
  '{{user.id}}': (i) => i.id,
  '{{principal.id}}': (i) => i.id,
  $CURRENT_USER_ID: (i) => i.id,
  '{{user.email}}': (i) => i.email,
  '{{principal.email}}': (i) => i.email,
  $CURRENT_USER_EMAIL: (i) => i.email,
  $CURRENT_USER_TEAMS: (i) => i.teams,
  $CURRENT_USER_ROLES: (i) => i.companyRoles,
  $CURRENT_CUSTOMAPP_USER_ID: (i) => i.appUserId,
};

/** Binds a predicate to an identity. One value it can't bind makes the whole predicate admit nothing. */
export function bindPredicate(p: Predicate, identity: Identity): Predicate | null {
  if (p.rowShare) {
    // Only a person holds shares: their own key, each of their teams, and the company.
    if (identity.kind !== 'USER' || identity.isAppUser || !identity.id) return null;
    return { ...p, rowShare: { keys: shareKeysOf(identity) } };
  }
  let unbound = false;
  const bind = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.flatMap((x) => bind(x) as unknown);
    if (typeof v === 'string') {
      const f = PLACEHOLDERS[v.trim()];
      if (f) {
        const value = f(identity);
        if (value === null || value === undefined) unbound = true;
        return value;
      }
      if (v.startsWith('$CURRENT_')) unbound = true;
    }
    return v;
  };
  const whereGroups = p.whereGroups.map((g) => ({ ...g, conditions: (g.conditions ?? []).map((c) => ({ ...c, value: bind(c.value) })) }));
  return unbound ? null : { ...p, whereGroups };
}

/** The share keys of a person: `U:<id>`, `T:<team>` for each team, and `C:company`. */
export function shareKeysOf(identity: Identity): string[] {
  return [`U:${identity.id}`, ...identity.teams.map((t) => `T:${t}`), 'C:company'];
}

/** Resolves what `identity` may do on a table from its roles' policies. */
export function resolveAccess(identity: Identity, policies: TablePolicy[]): Access {
  const open: Access = { exempt: false, denyAll: false, rows: null, columns: new Map(), preImage: [], postImage: [], checked: false };
  if (identity.kind === 'OWNER' || identity.kind === 'SYSTEM') return { ...open, exempt: true };
  if (identity.kind === 'ANONYMOUS') return { ...open, denyAll: true };
  // No applicable policy: the table stays open to the user, and masked columns stay masked.
  if (!policies.length) return open;

  const access: Access = { ...open, rows: [] };
  if (identity.kind === 'USER' && !identity.isAppUser && identity.id) access.writerKey = `U:${identity.id}`;
  let everyRow = false;
  for (const policy of policies) {
    if (policy.rowPredicate === null) {
      everyRow = true;
      continue;
    }
    const bound = bindPredicate(policy.rowPredicate, identity);
    if (bound) access.rows!.push(bound);
  }
  if (everyRow) access.rows = null;
  else if (!access.rows!.length) access.denyAll = true;

  const rank = (v: string | undefined): number => (v === undefined ? 0.5 : ['VISIBLE', 'MASKED', 'HIDDEN'].indexOf(v));
  for (const policy of policies) {
    for (const rule of policy.columnRules) {
      const prior = access.columns.get(rule.columnName);
      if (!prior) {
        access.columns.set(rule.columnName, { ...rule });
        continue;
      }
      const winner = rank(rule.visibility) < rank(prior.visibility) ? rule : prior;
      access.columns.set(rule.columnName, { ...winner, writable: prior.writable || rule.writable });
    }
  }

  // The write check: NONE policies look at the row before the update, the others at the row after it.
  let admitsAll = false;
  for (const policy of policies) {
    const custom = policy.writeCheck === 'CUSTOM' && policy.writePredicate !== null;
    const stored = custom ? policy.writePredicate : policy.rowPredicate;
    if (stored === null) {
      admitsAll = true;
      continue;
    }
    if (policy.writeCheck !== 'NONE') access.checked = true;
    const bound = bindPredicate(stored, identity);
    // Changing a shared row takes an EDITOR share.
    if (bound?.rowShare) bound.rowShare = { ...bound.rowShare, write: true };
    if (bound) (policy.writeCheck === 'NONE' ? access.preImage : access.postImage).push(bound);
  }
  if (admitsAll) access.checked = false;
  return access;
}

function maskText(text: string, strategy: string | undefined, hash: (s: string) => string): string {
  if (strategy === 'LAST_FOUR') return text.length <= 4 ? REDACTED : `••• ${text.slice(-4)}`;
  if (strategy === 'HASH') return hash(text);
  return REDACTED;
}

function copyRow(r: Row): Row {
  return { ...r, values: JSON.parse(JSON.stringify(r.values)) };
}

export class Store {
  readonly tables = new Map<string, TableDef>();
  /** Row shares (row-sharing tables). */
  shares: RowShare[] = [];
  private data = new Map<string, Row[]>();
  private nextId = 1;

  constructor(private readonly now: () => string, private readonly hash: (s: string) => string) {}

  add(def: TableDef): void {
    this.tables.set(def.logicalId, def);
    this.data.set(def.logicalId, []);
  }

  rows(table: TableDef): Row[] {
    return this.data.get(table.logicalId)!;
  }

  /** Every table's rows, deep-copied, with the id counter, so a test can go back to this point. */
  dump(): { rows: Record<string, Row[]>; nextId: number; shares: RowShare[] } {
    const rows: Record<string, Row[]> = {};
    for (const [k, list] of this.data) rows[k] = list.map(copyRow);
    return { rows, nextId: this.nextId, shares: this.shares.map((x) => ({ ...x })) };
  }

  restore(state: { rows: Record<string, Row[]>; nextId: number; shares?: RowShare[] }): void {
    for (const k of this.data.keys()) this.data.set(k, (state.rows[k] ?? []).map(copyRow));
    this.nextId = state.nextId;
    this.shares = (state.shares ?? []).map((x) => ({ ...x }));
  }

  /** A row is in an access predicate's scope: its where-groups match, or (ROW_SHARE) it is shared with the caller. */
  inScope(row: Row, table: TableDef, p: Predicate): boolean {
    if (!p.rowShare) return rowMatches(row, table, p);
    const { keys, write } = p.rowShare;
    const groupKey = this.groupKeyOf(table, row);
    return this.shares.some((s) => keys.includes(s.principalKey) && (!write || s.role === 'EDITOR')
      && ((s.kind === 'ROW' && s.table === table.logicalId && same(s.rowId, row.id))
        || (s.kind === 'GROUP' && groupKey !== null && s.group === table.rowShares?.group && s.key === groupKey)));
  }

  /** The row's share-group key, or null when the table has no share group or the row has no key. */
  groupKeyOf(table: TableDef, row: Row): string | null {
    const column = table.rowShares?.group ? table.rowShares.groupColumn : undefined;
    const value = column ? row.values[column] : null;
    return value === null || value === undefined || value === '' ? null : String(value);
  }

  /**
   * Shares a new row of a row-sharing table with its writer, as the platform does: a new share group is claimed (EDITOR on
   * the group), a row with no group key is shared on its own, and a group that has shares, or rows, is never claimed.
   */
  private shareWithWriter(table: TableDef, row: Row, access: Access): void {
    if (!table.rowShares || !access.writerKey) return;
    const key = this.groupKeyOf(table, row);
    if (key === null) {
      this.shares.push({ id: `rs_${this.shares.length + 1}`, kind: 'ROW', table: table.logicalId, rowId: row.id, principalKey: access.writerKey, role: 'EDITOR' });
      return;
    }
    const group = table.rowShares.group!;
    if (this.shares.some((s) => s.kind === 'GROUP' && s.group === group && s.key === key)) return;
    if (this.rows(table).some((r) => r !== row && this.groupKeyOf(table, r) === key)) return;
    this.shares.push({ id: `rs_${this.shares.length + 1}`, kind: 'GROUP', group, key, principalKey: access.writerKey, role: 'EDITOR' });
  }

  /** Builds a row: defaults, types and required columns, as an insert does. */
  private build(table: TableDef, plain: Record<string, unknown>): Row {
    const values: Record<string, unknown> = {};
    for (const k of Object.keys(plain)) {
      if (k === 'id') continue;
      const col = table.byName.get(k);
      if (!col) throw new DbError(`Column '${k}' not found in schema of ${table.logicalId}.`, 'UNKNOWN_COLUMN');
      values[k] = coerce(table, col, plain[k]);
    }
    for (const col of table.columns) {
      if (values[col.name] === undefined) values[col.name] = col.defaultValue === null ? null : coerce(table, col, col.defaultValue);
      if (col.required && values[col.name] === null) throw new DbError(`Column '${col.name}' of ${table.logicalId} is required.`, 'REQUIRED_COLUMN');
    }
    const at = this.now();
    const id = typeof plain['id'] === 'number' ? plain['id'] : this.nextId;
    this.nextId = Math.max(this.nextId, id) + 1;
    return { id, createdAt: at, updatedAt: at, values };
  }

  /** Test setup: rows go in directly, with no access checks. */
  seed(table: TableDef, plain: Record<string, unknown>): Row {
    const row = this.build(table, plain);
    this.rows(table).push(row);
    return row;
  }

  scope(table: TableDef, access: Access): Row[] {
    if (access.denyAll) return [];
    const rows = this.rows(table);
    return access.rows === null ? rows : rows.filter((r) => access.rows!.some((p) => this.inScope(r, table, p)));
  }

  /** What a row looks like to this identity: hidden columns gone, masked ones transformed. */
  present(table: TableDef, row: Row, access: Access): Record<string, Json> {
    const out: Record<string, Json> = {};
    for (const col of table.columns) {
      const value = row.values[col.name];
      const rule = access.columns.get(col.name);
      if (access.exempt || (!rule?.visibility && !col.masked) || rule?.visibility === 'VISIBLE') {
        out[col.name] = toCell(col, value);
        continue;
      }
      if (rule?.visibility === 'HIDDEN') continue;
      const cell: Json = { columnType: col.type };
      if (typeof value === 'string') cell.textValue = maskText(value, rule ? rule.maskStrategy : 'REDACT', this.hash);
      out[col.name] = cell;
    }
    return out;
  }

  wireRow(table: TableDef, row: Row, access: Access): Json {
    return { id: row.id, createdAt: row.createdAt, updatedAt: row.updatedAt, columnData: this.present(table, row, access) };
  }

  /** A write response's flat row: column to value, as this identity sees it. */
  flat(table: TableDef, row: Row, access: Access): Json {
    const shown = this.present(table, row, access);
    const out: Json = { id: row.id };
    for (const k of Object.keys(shown)) out[k] = cellValue(shown[k]);
    return out;
  }

  private readable(table: TableDef, column: string, access: Access): void {
    if (access.exempt || RESERVED.includes(column)) return;
    const rule = access.columns.get(column);
    const col = table.byName.get(column);
    if (rule ? rule.visibility !== 'VISIBLE' : col?.masked) throw new DbError(`You don't have access to column “${column}”.`, 'COLUMN_NOT_READABLE');
  }

  private writeViolations(columns: string[], access: Access): string[] {
    if (access.exempt) return [];
    const out: string[] = [];
    for (const c of columns) {
      const rule = access.columns.get(c);
      if (!rule) continue;
      if (rule.visibility === 'HIDDEN') out.push(`Column '${c}' is not accessible`);
      else if (!rule.writable) out.push(`Column '${c}' is read-only for your role`);
    }
    return out;
  }

  query(table: TableDef, req: Json, access: Access): Json {
    const predicate: Predicate = { whereGroups: req.whereGroups ?? [], groupsLogicalOperator: req.groupsLogicalOperator };
    for (const g of predicate.whereGroups) for (const c of g.conditions ?? []) this.readable(table, c.columnName, access);
    const orderBy: Array<{ columnName: string; direction?: string }> = req.orderBy ?? [];
    for (const o of orderBy) this.readable(table, o.columnName, access);
    const filtered = this.scope(table, access).filter((r) => rowMatches(r, table, predicate));
    const terms = orderBy.length ? orderBy : [{ columnName: 'created_at', direction: 'DESC' }, { columnName: 'id', direction: 'DESC' }];
    const sorted = [...filtered].sort((a, b) => {
      for (const t of terms) {
        const x = reservedValue(a, t.columnName);
        const y = reservedValue(b, t.columnName);
        const dir = String(t.direction ?? 'ASC').toUpperCase() === 'DESC' ? -1 : 1;
        // Nulls sort last ascending, as Postgres does.
        if (x === null || x === undefined) {
          if (y !== null && y !== undefined) return dir;
          continue;
        }
        if (y === null || y === undefined) return -dir;
        const d = compare(x, y);
        if (d !== 0) return d * dir;
      }
      return 0;
    });
    const requested = req.pageSize === undefined || req.pageSize === null || req.pageSize === '' ? DEFAULT_PAGE_SIZE : Number(req.pageSize);
    const size = Math.max(1, Math.min(requested, MAX_PAGE_SIZE));
    const cursorMode = req.cursor !== undefined && req.cursor !== null && req.cursor !== '';
    const start = cursorMode ? Number(req.cursor) : Math.max(0, (Number(req.page ?? 1) - 1) * size);
    const page = sorted.slice(start, start + size);
    const hasMore = start + size < sorted.length;
    const wantTotal = !cursorMode || req.includeTotal === true || req.includeTotal === 'true';
    const hidden = new Set(access.exempt ? [] : [...access.columns].filter(([, r]) => r.visibility === 'HIDDEN').map(([k]) => k));
    return {
      rows: page.map((r) => this.wireRow(table, r, access)),
      totalCount: wantTotal ? sorted.length : null,
      currentPage: cursorMode ? null : Number(req.page ?? 1),
      totalPages: wantTotal ? Math.ceil(sorted.length / size) : null,
      nextCursor: hasMore ? String(start + size) : null,
      hasMore,
      schema: { columnDefinitions: table.columns.filter((c) => !hidden.has(c.name)).map((c) => ({ columnName: c.name, columnType: c.type, masked: c.masked })) },
    };
  }

  private plainValues(table: TableDef, cells: Json): Record<string, unknown> {
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) throw new DbError(`values for ${table.logicalId} must be an object of column cells.`, 'BAD_VALUE');
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(cells)) out[k] = cellValue(cells[k]);
    return out;
  }

  insert(table: TableDef, cells: Json, access: Access): Row {
    const plain = this.plainValues(table, cells);
    const violations = this.writeViolations(Object.keys(plain), access);
    if (violations.length) throw new DbError(violations.join('; '), 'COLUMN_NOT_WRITABLE');
    const before = this.nextId;
    const row = this.build(table, plain);
    const sharesBefore = this.shares.length;
    this.shareWithWriter(table, row, access);
    if (!access.exempt && (access.denyAll || (access.rows !== null && !access.rows.some((p) => this.inScope(row, table, p))))) {
      this.nextId = before;
      this.shares.length = sharesBefore;
      throw new DbError(INSERT_OUT_OF_SCOPE, 'ROW_OUT_OF_SCOPE');
    }
    this.rows(table).push(row);
    return row;
  }

  update(table: TableDef, rowId: unknown, cells: Json, access: Access): { oldRow: Row; newRow: Row } {
    if (table.appendOnly) throw new DbError(APPEND_ONLY_ERROR, 'APPEND_ONLY');
    const plain = this.plainValues(table, cells);
    if (!Object.keys(plain).length) throw new DbError(`Update on ${table.logicalId} has no values.`, 'BAD_VALUE');
    const violations = this.writeViolations(Object.keys(plain), access);
    if (violations.length) throw new DbError(violations.join('; '), 'COLUMN_NOT_WRITABLE');
    const row = this.scope(table, access).find((r) => same(r.id, rowId));
    if (!row) throw new DbError(`Row with ID ${String(rowId)} not found`, 'ROW_NOT_FOUND');
    const values = { ...row.values };
    for (const k of Object.keys(plain)) {
      const col = table.byName.get(k);
      if (!col) throw new DbError(`Column '${k}' not found in schema of ${table.logicalId}.`, 'UNKNOWN_COLUMN');
      values[k] = coerce(table, col, plain[k]);
      if (col.required && values[k] === null) throw new DbError(`Column '${k}' of ${table.logicalId} is required.`, 'REQUIRED_COLUMN');
    }
    const next: Row = { ...row, values, updatedAt: this.now() };
    if (!access.exempt && access.checked) {
      const ok = access.preImage.some((p) => this.inScope(row, table, p)) || access.postImage.some((p) => this.inScope(next, table, p));
      if (!ok) throw new DbError(UPDATE_OUT_OF_SCOPE, 'ROW_OUT_OF_SCOPE');
    }
    const oldRow = { ...row };
    Object.assign(row, next);
    return { oldRow, newRow: row };
  }

  delete(table: TableDef, predicate: Predicate, access: Access): Row[] {
    if (table.appendOnly) throw new DbError(APPEND_ONLY_ERROR, 'APPEND_ONLY');
    const gone = this.scope(table, access).filter((r) => rowMatches(r, table, predicate));
    const ids = new Set(gone.map((r) => r.id));
    this.data.set(table.logicalId, this.rows(table).filter((r) => !ids.has(r.id)));
    return gone;
  }
}
