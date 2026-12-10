import type { AutessaClient, RequestOptions } from './client';

/**
 * How an endpoint pages. The API has four styles today:
 * - `cursor`: new endpoints, `?cursor=` in, `{items, nextCursor}` out.
 * - `bodyCursor`: AutessaDB and Drive, `cursor` in the POST body, `{nextCursor, hasMore}` out.
 * - `after`: call redaction, `?after=` in, `{jobs|items, next}` out.
 * - `page`: evaluations, `?page=&pageSize=` in, `{totalCount, page, pageSize}` out. Pages start at 0.
 */
export type PaginationStyle =
  | { kind: 'cursor'; itemsKey?: string }
  | { kind: 'bodyCursor'; itemsKey?: string }
  | { kind: 'after'; itemsKey?: string }
  | { kind: 'page'; itemsKey?: string; pageSize?: number; firstPage?: number };

const ITEM_KEYS = ['items', 'jobs', 'rows', 'results', 'matches', 'files', 'events', 'tools', 'numbers'];

type Body = Record<string, unknown>;

function itemsOf(body: Body, key?: string): unknown[] {
  if (key) return Array.isArray(body[key]) ? (body[key] as unknown[]) : [];
  for (const k of ITEM_KEYS) if (Array.isArray(body[k])) return body[k] as unknown[];
  return [];
}

/** Picks a style from the first page's shape. */
export function detectStyle(body: Body, method: string): PaginationStyle {
  if ('nextCursor' in body || 'hasMore' in body) {
    return method === 'GET' ? { kind: 'cursor' } : { kind: 'bodyCursor' };
  }
  if ('next' in body) return { kind: 'after' };
  if ('totalCount' in body || 'pageSize' in body) return { kind: 'page' };
  return { kind: 'cursor' };
}

/** One page of results plus the raw response body. */
export interface Page<T> {
  items: T[];
  body: Body;
}

/**
 * Async iterator over every item across pages.
 *
 *   for await (const item of paginator) { ... }       // items
 *   for await (const page of paginator.pages()) { ... } // whole pages
 *   const all = await paginator.toArray({ max: 500 });
 */
export class Paginator<T> implements AsyncIterable<T> {
  constructor(
    private readonly client: AutessaClient,
    private readonly opts: RequestOptions,
    private readonly style?: PaginationStyle,
  ) {}

  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let style = this.style;
    let query = { ...(this.opts.query ?? {}) };
    let body = this.opts.body !== undefined ? { ...(this.opts.body as Body) } : undefined;
    let page = 0;
    const seen = new Set<string>();

    if (style?.kind === 'page') {
      page = Number(query['page'] ?? style.firstPage ?? 0);
      query['page'] = page;
      if (style.pageSize && query['pageSize'] === undefined) query['pageSize'] = style.pageSize;
    }

    for (;;) {
      const res = (await this.client.request<Body>({ ...this.opts, query, ...(body ? { body } : {}) })) ?? {};
      style = style ?? detectStyle(res, this.opts.method);
      const items = itemsOf(res, style.itemsKey) as T[];
      yield { items, body: res };

      let token: string | undefined;
      switch (style.kind) {
        case 'cursor':
        case 'bodyCursor': {
          const next = res['nextCursor'];
          const more = res['hasMore'];
          if (typeof next !== 'string' || !next || more === false) return;
          token = next;
          if (style.kind === 'cursor') query = { ...query, cursor: next };
          else body = { ...(body ?? {}), cursor: next };
          break;
        }
        case 'after': {
          const next = res['next'];
          if (typeof next !== 'string' || !next) return;
          token = next;
          query = { ...query, after: next };
          break;
        }
        case 'page': {
          if (items.length === 0) return;
          const first = style.firstPage ?? 0;
          const current = Number(res['page'] ?? query['page'] ?? first);
          const size = Number(res['pageSize'] ?? query['pageSize'] ?? items.length);
          const total = res['totalCount'];
          if (typeof total === 'number' && (current - first + 1) * size >= total) return;
          if (typeof total !== 'number' && items.length < size) return;
          page = current + 1;
          token = String(page);
          query = { ...query, page };
          break;
        }
      }
      // Stop if the server hands back a token we already used (protects against loops).
      if (token !== undefined) {
        if (seen.has(token)) return;
        seen.add(token);
      }
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for await (const page of this.pages()) {
      for (const item of page.items) yield item;
    }
  }

  /** Collects items into an array, stopping after `max` items (default: all). */
  async toArray(options: { max?: number } = {}): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this) {
      out.push(item);
      if (options.max !== undefined && out.length >= options.max) break;
    }
    return out;
  }
}
