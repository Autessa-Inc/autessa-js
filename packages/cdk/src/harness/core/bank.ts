/**
 * A fake of the platform's Bank accounts and Payments connectors, so tools that use `bank.*` and `payments.*`
 * (and apps that call `/autessa_poweruser/connectors/bank/*` and `/autessa_poweruser/payments/transfers/*`) run
 * locally with no Plaid and no bank. A bank connection is a normal connector, so the fake keeps the normal connector
 * rule (the one behind `connector.getAuth`): a caller uses a connection its person owns or has been shared, one
 * shared with the app a visitor arrived through, or one shared with the whole company. Anything else answers
 * CONNECTOR_NOT_FOUND, as a missing connection does. Accounts carry the last 4 digits everywhere except
 * `bank.authNumbers`, and transfers are idempotent. There is nothing here to link or exchange a bank: connections
 * come from the test's `bank` fixture, as they come from the Connectors tab on the platform. No Node APIs: the same
 * code runs in each CDK's local sandbox.
 */
import type { Json } from './db';

const NETWORKS = new Set(['ach', 'same-day-ach', 'rtp']);
const MAX_AMOUNT_CENTS = 9_999_999_999;
/** The statuses that can't reach the bank until the owner reconnects. */
const RECONNECT = new Set(['NEEDS_RECONNECT', 'NEEDS_REAUTH']);

/** One account of a fake connection. Numbers are optional; only `bank.authNumbers` ever returns them. */
export interface FakeBankAccount {
  accountId: string;
  /** The last 4 digits (longer values are cut to the last 4, as the platform does). */
  mask?: string;
  name?: string;
  officialName?: string;
  type?: string;
  subtype?: string;
  currentCents?: number | null;
  availableCents?: number | null;
  currency?: string;
  routingNumber?: string;
  accountNumber?: string;
  wireRoutingNumber?: string;
  /** Who the bank says owns the account, for `identityMatch` (100 when a field matches, else 0). */
  owner?: { legalName?: string; email?: string; phone?: string };
  /** Fixed `identityMatch` scores instead (`legalName`, `emailAddress`, `phoneNumber`, `address`). */
  identityScores?: Record<string, number>;
}

export interface FakeBankTransaction {
  transactionId: string;
  accountId: string;
  /** Plaid's sign: positive is money out of the account. */
  amountCents: number;
  date: string;
  name?: string;
  merchantName?: string;
  authorizedDate?: string;
  pending?: boolean;
  category?: string;
  currency?: string;
  /** The bank's raw description. */
  originalDescription?: string;
  accountOwner?: string;
  /** Name of the first counterparty. */
  counterparty?: string;
}

/** Who a connection is shared with, as on the Connectors tab's Share and `connector.shareWithApp`. */
export interface FakeBankSharing {
  /** Shared with the whole company: everyone, every key and every app visitor uses it. */
  company?: boolean;
  /** People, by user id or email (the `as` identity's `user.id` or `user.email`, `owner` for the default person). */
  users?: string[];
  /** Teams (the `as` identity's `teams`). */
  teams?: string[];
  /** Apps, by logicalId or name (`connector.shareWithApp`): that app's visitors use it. */
  apps?: string[];
}

/** A bank login someone connected on the Connectors tab. */
export interface FakeBankConnection {
  /** A sqid or a number. Scripts and apps pass it back as it is. */
  connectorId: string | number;
  name?: string;
  institutionName?: string;
  /** HEALTHY (default), NEEDS_RECONNECT (or NEEDS_REAUTH) or PENDING_EXPIRATION. NEEDS_RECONNECT refuses every call that reaches the bank. */
  status?: string;
  /** The person who connected it, by user id or email. Default `owner`, the person a run acts as when it names no `as`. */
  owner?: string;
  /** Who else may use it. Default: nobody (private to its owner). */
  sharedWith?: FakeBankSharing;
  accounts?: FakeBankAccount[];
  /** In date order: `transactionsSync` pages through them with its cursor. */
  transactions?: FakeBankTransaction[];
}

export interface FakeBankFixture {
  /** False: every call answers NOT_ENABLED, as with the platform's switch off. Default true. */
  enabled?: boolean;
  connections?: FakeBankConnection[];
  /**
   * The money rail. NACHA (default): debits and credits wait as PENDING_FILE for `payments.nachaFile`. MOOV or DWOLLA:
   * they are PENDING. NONE: TRANSFER_NOT_ENABLED, as before a company's payments account is set up.
   */
  paymentsProvider?: 'NACHA' | 'MOOV' | 'DWOLLA' | 'NONE';
  /** The app a visitor (an app user or an anonymous visitor) arrived through. Default: the project's only app. */
  app?: string;
}

const FIXTURE_KEYS = ['enabled', 'connections', 'paymentsProvider', 'app'];
const CONNECTION_KEYS = ['connectorId', 'name', 'institutionName', 'status', 'owner', 'sharedWith', 'accounts', 'transactions'];
const SHARING_KEYS = ['company', 'users', 'teams', 'apps'];
const DEFAULT_OWNER = 'owner';

/**
 * Who is calling, resolved by the backend from the run's identity (never from the call's arguments), as the
 * platform's acting identity: a person, an app's visitor, or neither (a system run).
 */
export interface BankCaller {
  /** The person the call acts as: their user id and email, and their teams. Null when it acts as nobody. */
  person: { ids: string[]; teams: string[] } | null;
  /** For a visitor (an app user or an anonymous visitor) with no person: the app's logicalId and name. */
  app: string[] | null;
}

/** A refusal or failure with the platform's code. */
export class BankError extends Error {
  constructor(readonly code: string, message: string, readonly status: number, readonly retryable = false) {
    super(message);
  }
}

interface Transfer {
  transferId: string;
  provider: string;
  direction: 'DEBIT' | 'CREDIT';
  network: string;
  amountCents: number;
  currency: string;
  connectorId: string;
  accountId: string;
  description: string | null;
  status: string;
  failureCode: string | null;
  failureReason: string | null;
  expectedOn: string | null;
  createdAt: string;
  updatedAt: string;
  idempotencyKey: string;
}

interface TransferEvent {
  eventId: number;
  transferId: string;
  type: string;
  status: string;
  code: string | null;
  at: string;
}

const badInput = (message: string): BankError => new BankError('BAD_INPUT', message, 400);
const notFound = (): BankError => new BankError('CONNECTOR_NOT_FOUND', "Bank connection not found, or it isn't shared with the person or app this call runs as.", 404);

function unknownKeys(o: Json, allowed: string[], where: string): void {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${where} must be an object.`);
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`${where}: unknown key "${k}". Expected one of: ${allowed.join(', ')}.`);
}

function stringList(v: Json, where: string): void {
  if (v === undefined) return;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x === '')) throw new Error(`${where} must be a list of names.`);
}

function last4(mask: unknown): string | null {
  if (mask === undefined || mask === null) return null;
  const s = String(mask);
  return s.length <= 4 ? s : s.slice(-4);
}

function args(json: Json): Json {
  if (json === undefined || json === null || json === '') return {};
  if (typeof json === 'object' && !Array.isArray(json)) return json;
  try {
    const o = JSON.parse(String(json));
    if (o && typeof o === 'object' && !Array.isArray(o)) return o;
  } catch {
    // below
  }
  throw badInput('Arguments must be a JSON object.');
}

function wholeNumber(v: Json, key: string): number | null {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'number' ? v : Number(String(v).trim());
  if (!Number.isInteger(n)) throw badInput(`${key} must be a whole number.`);
  return n;
}

export class FakeBank {
  private fixture: FakeBankFixture | null = null;
  private transfers: Transfer[] = [];
  private events: TransferEvent[] = [];
  private seq = 0;

  constructor(
    /** The fake clock, as ISO 8601. */
    private readonly now: () => string,
    /** Hex SHA-256, from the host. */
    private readonly sha256: (text: string) => string,
  ) {}

  /** Replaces the fake's connections (and forgets transfers). Null turns the fake back to "no banks". */
  load(fixture: Json): void {
    this.transfers = [];
    this.events = [];
    this.seq = 0;
    if (fixture === undefined || fixture === null) {
      this.fixture = null;
      return;
    }
    if (fixture && typeof fixture === 'object' && 'grants' in fixture) {
      throw new Error('bank.grants: bank connections have no grants. A bank connection is a normal connector: share it with a person, team, app or the company in the connection\'s sharedWith.');
    }
    unknownKeys(fixture, FIXTURE_KEYS, 'bank');
    (fixture.connections ?? []).forEach((c: Json, i: number) => {
      unknownKeys(c, CONNECTION_KEYS, `bank.connections[${i}]`);
      if (c.connectorId === undefined || c.connectorId === null || c.connectorId === '') throw new Error(`bank.connections[${i}] needs a connectorId.`);
      for (const a of c.accounts ?? []) if (!a?.accountId) throw new Error(`bank.connections[${i}]: every account needs an accountId.`);
      if (c.owner !== undefined && (typeof c.owner !== 'string' || c.owner === '')) throw new Error(`bank.connections[${i}].owner must be a user id or email.`);
      if (c.sharedWith !== undefined) {
        unknownKeys(c.sharedWith, SHARING_KEYS, `bank.connections[${i}].sharedWith`);
        if (c.sharedWith.company !== undefined && typeof c.sharedWith.company !== 'boolean') throw new Error(`bank.connections[${i}].sharedWith.company must be true or false.`);
        for (const k of ['users', 'teams', 'apps']) stringList(c.sharedWith[k], `bank.connections[${i}].sharedWith.${k}`);
      }
    });
    const provider = fixture.paymentsProvider ?? 'NACHA';
    if (!['NACHA', 'MOOV', 'DWOLLA', 'NONE'].includes(provider)) throw new Error('bank.paymentsProvider must be NACHA, MOOV, DWOLLA or NONE.');
    this.fixture = JSON.parse(JSON.stringify(fixture));
  }

  /** The app visitors arrive through, when the fixture names one. */
  appName(): string | undefined {
    return this.fixture?.app;
  }

  // ---------------------------------------------------------------- Script helpers: bank.* and payments.*

  /** `bank.<method>` / `payments.<method>` from a tool run. Answers the platform's JSON text, never throws a BankError. */
  script(helper: 'bank' | 'payments', method: string, a: Json[], caller: BankCaller): string {
    try {
      const data = helper === 'bank' ? this.bankHelper(method, a, caller) : this.paymentsHelper(method, a, caller);
      return JSON.stringify({ success: true, data });
    } catch (e) {
      if (!(e instanceof BankError)) throw e;
      return JSON.stringify({ success: false, code: e.code, error: e.message, retryable: e.retryable });
    }
  }

  /** Whether the helper has this method (an unknown one is a TypeError in the script, as on the platform). */
  static has(helper: string, method: string): boolean {
    const methods: Record<string, string[]> = {
      bank: ['accounts', 'balances', 'transactionsSync', 'identityMatch', 'authNumbers'],
      payments: ['authorize', 'debit', 'credit', 'status', 'events', 'nachaFile'],
    };
    return (methods[helper] ?? []).includes(method);
  }

  /**
   * `connector.listConnectors()` when the fake holds a bank fixture: the bank connections the caller may use, in the
   * platform's shape. (The fake holds only bank connections; stub the call to list others.) Null without a fixture.
   */
  listConnectors(caller: BankCaller): string | null {
    if (!this.fixture) return null;
    const usable = (this.fixture.connections ?? []).filter((c) => this.mayUse(caller, c));
    return JSON.stringify({
      success: true,
      connectors: usable.map((c) => ({
        connectorId: String(c.connectorId),
        connectorSqid: String(c.connectorId),
        legacyConnectorId: c.connectorId,
        connectorName: c.name ?? c.institutionName ?? 'Bank account',
        connectorType: 'PLAID_BANK',
        isActive: true,
      })),
    });
  }

  private bankHelper(method: string, a: Json[], caller: BankCaller): Json {
    const id = this.connectorIdOf(a[0]);
    switch (method) {
      case 'accounts': return this.accounts(caller, id);
      case 'balances': {
        const o = args(a[1]);
        return this.balances(caller, id, Array.isArray(o.accountIds) ? o.accountIds.map(String) : null);
      }
      case 'transactionsSync': {
        const o = args(a[1]);
        return this.transactionsSync(caller, id, o.cursor ?? null, wholeNumber(o.count, 'count'));
      }
      case 'identityMatch': return this.identityMatch(caller, id, args(a[1]));
      case 'authNumbers': return this.authNumbers(caller, id, a[1] === undefined || a[1] === null ? null : String(a[1]));
      default: throw new Error(`bank.${method} isn't a bank helper method.`);
    }
  }

  private paymentsHelper(method: string, a: Json[], caller: BankCaller): Json {
    switch (method) {
      case 'authorize': {
        const o = args(a[0]);
        const direction = String(o.direction ?? '').toUpperCase();
        if (direction !== 'DEBIT' && direction !== 'CREDIT') throw badInput('direction must be DEBIT or CREDIT.');
        return this.move(caller, direction, o, false);
      }
      case 'debit': return this.move(caller, 'DEBIT', args(a[0]), true);
      case 'credit': return this.move(caller, 'CREDIT', args(a[0]), true);
      case 'status': return this.view(this.readable(caller, a[0] === undefined || a[0] === null ? null : String(a[0])));
      case 'events': {
        const o = args(a[0]);
        return this.transferEvents(caller, wholeNumber(o.afterId, 'afterId') ?? 0, wholeNumber(o.limit, 'limit') ?? 100);
      }
      case 'nachaFile': return this.nachaFile(caller, args(a[0]));
      default: throw new Error(`payments.${method} isn't a payments helper method.`);
    }
  }

  // ---------------------------------------------------------------- App REST: /autessa_poweruser/...

  /**
   * One `/autessa_poweruser/connectors/bank/*` or `/autessa_poweruser/payments/transfers/*` call, as the request's
   * acting identity. `route` is the path after `/autessa_poweruser/`. Answers the platform's HTTP status and body, or
   * null for a route the platform doesn't have.
   */
  appCall(route: string, body: Json, caller: BankCaller): { status: number; body: Json } | null {
    const b: Json = body && typeof body === 'object' ? body : {};
    const run = (fn: () => Json): { status: number; body: Json } => {
      try {
        return { status: 200, body: { data: fn() } };
      } catch (e) {
        if (!(e instanceof BankError)) throw e;
        return { status: e.status, body: { errors: [e.message], code: e.code, errorCode: e.code, retryable: e.retryable } };
      }
    };
    switch (route) {
      case 'connectors/bank/list': return run(() => this.list(caller));
      case 'connectors/bank/accounts': return run(() => this.accounts(caller, this.connectorIdOf(b.connectorId), b.refresh === true || b.refresh === 'true'));
      case 'connectors/bank/balances': return run(() => this.balances(caller, this.connectorIdOf(b.connectorId), this.stringList(b.accountIds, 'accountIds')));
      case 'connectors/bank/transactions/sync': return run(() => this.transactionsSync(caller, this.connectorIdOf(b.connectorId), b.cursor ?? null, wholeNumber(b.count, 'count')));
      case 'connectors/bank/identity/match': return run(() => this.identityMatch(caller, this.connectorIdOf(b.connectorId), b));
      case 'payments/transfers/list': return run(() => this.transferList(caller, wholeNumber(b.limit, 'limit') ?? 50));
      case 'payments/transfers/get': return run(() => this.view(this.readable(caller, b.transferId === undefined || b.transferId === null ? null : String(b.transferId))));
      case 'payments/transfers/events': return run(() => this.transferEvents(caller, wholeNumber(b.afterId, 'afterId') ?? 0, wholeNumber(b.limit, 'limit') ?? 100));
      default: return null;
    }
  }

  /** A connector id: the sqid or the number, as the platform takes both. */
  private connectorIdOf(v: Json): string {
    if (v === undefined || v === null || String(v).trim() === '') throw badInput('connectorId is required.');
    return String(v).trim();
  }

  private stringList(v: Json, key: string): string[] | null {
    if (v === undefined || v === null) return null;
    if (!Array.isArray(v)) throw badInput(`${key} must be a list.`);
    return v.map(String);
  }

  // ---------------------------------------------------------------- The rule

  private requireEnabled(): FakeBankFixture {
    const f = this.fixture;
    if (f && f.enabled === false) throw new BankError('NOT_ENABLED', "Bank accounts aren't available on this deployment.", 403);
    return f ?? {};
  }

  /**
   * The normal connector rule (`connector.getAuth`'s): a person uses what they own or was shared with them, a team
   * they're in, or the company; a visitor with no person uses what was shared with the app or the company; a run
   * with neither uses only what was shared with the company.
   */
  private mayUse(caller: BankCaller, c: FakeBankConnection): boolean {
    const s = c.sharedWith ?? {};
    if (s.company === true) return true;
    if (caller.person) {
      const ids = caller.person.ids;
      if (ids.includes(c.owner ?? DEFAULT_OWNER)) return true;
      if ((s.users ?? []).some((u) => ids.includes(u))) return true;
      return (s.teams ?? []).some((t) => caller.person!.teams.includes(t));
    }
    return caller.app !== null && (s.apps ?? []).some((a) => caller.app!.includes(a));
  }

  /** The connection, if the caller may use it; else CONNECTOR_NOT_FOUND, exactly as for a missing one. */
  private use(caller: BankCaller, id: string): FakeBankConnection {
    const c = (this.requireEnabled().connections ?? []).find((x) => String(x.connectorId) === id);
    if (!c || !this.mayUse(caller, c)) throw notFound();
    return c;
  }

  /** The bank answered: a connection that needs reconnecting can't reach it. */
  private reachable(c: FakeBankConnection): void {
    if (RECONNECT.has(String(c.status))) {
      throw new BankError('NEEDS_RECONNECT', 'This bank connection needs to be reconnected by its owner on the Connectors tab.', 409);
    }
  }

  private account(c: FakeBankConnection, accountId: string | null): FakeBankAccount {
    if (!accountId) throw badInput('accountId is required.');
    const a = (c.accounts ?? []).find((x) => x.accountId === accountId);
    if (!a) throw new BankError('NOT_FOUND', 'Account not found on this bank connection.', 404);
    return a;
  }

  private static accountView(a: FakeBankAccount): Json {
    return { accountId: a.accountId, mask: last4(a.mask), name: a.name ?? null, officialName: a.officialName ?? null, type: a.type ?? null, subtype: a.subtype ?? null };
  }

  private static sharingLevel(c: FakeBankConnection): string {
    const s = c.sharedWith ?? {};
    if (s.company === true) return 'COMPANY';
    return (s.users ?? []).length || (s.teams ?? []).length || (s.apps ?? []).length ? 'SPECIFIC_MEMBER' : 'PRIVATE';
  }

  // ---------------------------------------------------------------- bank

  /** The connections the caller may use, as `/autessa_poweruser/connectors/bank/list` answers them. */
  list(caller: BankCaller): Json {
    return (this.requireEnabled().connections ?? [])
      .filter((c) => this.mayUse(caller, c))
      .map((c) => ({
        connectorId: String(c.connectorId),
        name: c.name ?? c.institutionName ?? 'Bank account',
        institutionName: c.institutionName ?? null,
        status: RECONNECT.has(String(c.status)) ? 'NEEDS_REAUTH' : c.status ?? 'HEALTHY',
        lastErrorCode: null,
        linkedAt: null,
        lastSyncAt: null,
        accounts: (c.accounts ?? []).map(FakeBank.accountView),
        ownerId: c.owner ?? DEFAULT_OWNER,
        sharingLevel: FakeBank.sharingLevel(c),
      }));
  }

  accounts(caller: BankCaller, connectorId: string, refresh = false): Json {
    const c = this.use(caller, connectorId);
    if (refresh) this.reachable(c);
    return (c.accounts ?? []).map(FakeBank.accountView);
  }

  balances(caller: BankCaller, connectorId: string, accountIds: string[] | null): Json {
    const c = this.use(caller, connectorId);
    this.reachable(c);
    const wanted = accountIds && accountIds.length ? accountIds.map((id) => this.account(c, id)) : c.accounts ?? [];
    return wanted.map((a) => ({ accountId: a.accountId, mask: last4(a.mask), currentCents: a.currentCents ?? null, availableCents: a.availableCents ?? null, currency: a.currency ?? 'USD' }));
  }

  transactionsSync(caller: BankCaller, connectorId: string, cursor: Json, count: number | null): Json {
    const c = this.use(caller, connectorId);
    this.reachable(c);
    let start = 0;
    if (cursor !== null && cursor !== undefined && cursor !== '') {
      const m = /^local-cursor-(\d+)$/.exec(String(cursor));
      if (!m) throw new BankError('CURSOR_RESET', 'This cursor is no longer valid. Start again without a cursor.', 409);
      start = Number(m[1]);
    }
    const size = Math.max(1, Math.min(500, count ?? 100));
    const all = c.transactions ?? [];
    const page = all.slice(start, start + size);
    const next = start + page.length;
    return {
      added: page.map((t) => ({
        transactionId: t.transactionId,
        accountId: t.accountId,
        amountCents: t.amountCents,
        currency: t.currency ?? 'USD',
        date: t.date,
        authorizedDate: t.authorizedDate ?? null,
        name: t.name ?? null,
        merchantName: t.merchantName ?? null,
        pending: t.pending === true,
        category: t.category ?? null,
        originalDescription: t.originalDescription ?? null,
        accountOwner: t.accountOwner ?? null,
        counterparty: t.counterparty ?? null,
      })),
      modified: [],
      removed: [],
      nextCursor: `local-cursor-${next}`,
      hasMore: next < all.length,
    };
  }

  identityMatch(caller: BankCaller, connectorId: string, q: Json): Json {
    const c = this.use(caller, connectorId);
    this.reachable(c);
    const a = this.account(c, q.accountId === undefined || q.accountId === null ? null : String(q.accountId));
    if (a.identityScores) return { accountId: a.accountId, scores: { ...a.identityScores } };
    const same = (x: Json, y: Json): number => (String(x ?? '').trim().toLowerCase() === String(y ?? '').trim().toLowerCase() ? 100 : 0);
    const scores: Record<string, number> = {};
    if (q.legalName != null) scores['legalName'] = same(q.legalName, a.owner?.legalName);
    if (q.email != null) scores['emailAddress'] = same(q.email, a.owner?.email);
    if (q.phone != null) scores['phoneNumber'] = same(String(q.phone).replace(/\D/g, ''), String(a.owner?.phone ?? '').replace(/\D/g, ''));
    return { accountId: a.accountId, scores };
  }

  /** Scripts only (no REST route): the full numbers of one account. */
  authNumbers(caller: BankCaller, connectorId: string, accountId: string | null): Json {
    const c = this.use(caller, connectorId);
    this.reachable(c);
    const a = this.account(c, accountId);
    return { accountId: a.accountId, mask: last4(a.mask), routingNumber: a.routingNumber ?? null, accountNumber: a.accountNumber ?? null, wireRoutingNumber: a.wireRoutingNumber ?? null };
  }

  // ---------------------------------------------------------------- payments

  private move(caller: BankCaller, direction: 'DEBIT' | 'CREDIT', o: Json, submit: boolean): Json {
    const connectorId = this.connectorIdOf(o.connectorId);
    const c = this.use(caller, connectorId);
    const amount = wholeNumber(o.amountCents, 'amountCents');
    if (amount === null) throw badInput('amountCents is required.');
    if (amount <= 0 || amount > MAX_AMOUNT_CENTS) throw badInput('amountCents must be a positive whole number of cents.');
    const key = o.idempotencyKey === undefined || o.idempotencyKey === null ? '' : String(o.idempotencyKey);
    if (!key.trim() || key.length > 128) throw badInput('idempotencyKey is required (1-128 characters): reuse it to retry safely.');
    const network = o.network === undefined || o.network === null ? 'ach' : String(o.network).trim().toLowerCase();
    if (!NETWORKS.has(network)) throw badInput('network must be ach, same-day-ach or rtp.');
    const description = o.description === undefined || o.description === null ? null : String(o.description).trim();
    if (description !== null && description.length > 80) throw badInput('description is at most 80 characters.');
    const account = this.account(c, o.accountId === undefined || o.accountId === null ? null : String(o.accountId));

    // Idempotent per company, whoever retries.
    let t = this.transfers.find((x) => x.idempotencyKey === key);
    if (t) {
      if (t.direction !== direction || t.amountCents !== amount || t.accountId !== account.accountId || t.connectorId !== connectorId) {
        throw badInput('That idempotencyKey was already used for a different transfer.');
      }
      if (!submit || t.status !== 'AUTHORIZED') return this.view(t);
    } else {
      const provider = this.fixture?.paymentsProvider ?? 'NACHA';
      if (provider === 'NONE') throw new BankError('TRANSFER_NOT_ENABLED', "Payments aren't set up for this company yet.", 409);
      this.reachable(c);
      const now = this.now();
      t = {
        transferId: `pt_local_${++this.seq}`,
        provider,
        direction,
        network,
        amountCents: amount,
        currency: 'USD',
        connectorId,
        accountId: account.accountId,
        description,
        status: 'AUTHORIZED',
        failureCode: null,
        failureReason: null,
        expectedOn: null,
        createdAt: now,
        updatedAt: now,
        idempotencyKey: key,
      };
      // The fake's one decline rule: a debit larger than the account's available balance.
      if (direction === 'DEBIT' && typeof account.availableCents === 'number' && amount > account.availableCents) {
        t.status = 'DECLINED';
        t.failureCode = 'NSF';
        t.failureReason = 'Not enough funds in the account.';
      }
      this.transfers.push(t);
      this.event(t, 'AUTHORIZATION', null);
      if (t.status === 'DECLINED' || !submit) return this.view(t);
    }
    t.status = t.provider === 'NACHA' ? 'PENDING_FILE' : 'PENDING';
    t.updatedAt = this.now();
    this.event(t, 'CREATED', null);
    return this.view(t);
  }

  private event(t: Transfer, type: string, code: string | null): void {
    this.events.push({ eventId: this.events.length + 1, transferId: t.transferId, type, status: t.status, code, at: this.now() });
  }

  /** A transfer is readable by whoever may use its connection. */
  private mayRead(caller: BankCaller, t: Transfer): boolean {
    const c = (this.fixture?.connections ?? []).find((x) => String(x.connectorId) === t.connectorId);
    return c !== undefined && this.mayUse(caller, c);
  }

  private readable(caller: BankCaller, transferId: string | null): Transfer {
    this.requireEnabled();
    if (!transferId) throw badInput('transferId is required.');
    const t = this.transfers.find((x) => x.transferId === transferId.trim());
    if (!t || !this.mayRead(caller, t)) throw new BankError('NOT_FOUND', 'Transfer not found.', 404);
    return t;
  }

  private transferList(caller: BankCaller, limit: number): Json {
    this.requireEnabled();
    const newest = [...this.transfers].reverse().filter((t) => this.mayRead(caller, t));
    return newest.slice(0, Math.max(1, Math.min(200, limit))).map((t) => this.view(t));
  }

  private transferEvents(caller: BankCaller, afterId: number, limit: number): Json {
    this.requireEnabled();
    const rows = this.events.filter((e) => e.eventId > afterId).slice(0, Math.max(1, Math.min(500, limit)));
    const out: Json[] = [];
    let last = afterId;
    for (const e of rows) {
      last = e.eventId;
      const t = this.transfers.find((x) => x.transferId === e.transferId);
      if (t && this.mayRead(caller, t)) out.push({ ...e });
    }
    return { events: out, nextAfterId: last };
  }

  private nachaFile(caller: BankCaller, o: Json): Json {
    const connectorId = this.connectorIdOf(o.connectorId);
    this.use(caller, connectorId);
    if (o.effectiveDate != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(o.effectiveDate))) throw badInput('effectiveDate must be YYYY-MM-DD.');
    const pending = this.transfers.filter((t) => t.provider === 'NACHA' && t.status === 'PENDING_FILE' && t.connectorId === connectorId);
    if (!pending.length) throw badInput('No transfers are waiting for a NACHA file on this connection.');
    const debit = pending.filter((t) => t.direction === 'DEBIT').reduce((n, t) => n + t.amountCents, 0);
    const credit = pending.filter((t) => t.direction === 'CREDIT').reduce((n, t) => n + t.amountCents, 0);
    // A stand-in with the file's totals, not a bank-valid ACH file: test the real one in a tenant.
    const content = [
      `LOCAL NACHA STAND-IN effectiveDate=${String(o.effectiveDate ?? '')} company=${String(o.originator?.companyName ?? '')}`,
      ...pending.map((t) => `${t.direction} ${t.transferId} account=${t.accountId} amountCents=${t.amountCents}`),
      `TOTAL debitCents=${debit} creditCents=${credit} entries=${pending.length}`,
    ].join('\n');
    const fileId = `nf_local_${++this.seq}`;
    for (const t of pending) {
      t.status = 'IN_FILE';
      t.updatedAt = this.now();
      this.event(t, 'STATUS', null);
    }
    return { fileId, content, sha256: this.sha256(content), entryCount: pending.length, totalDebitCents: debit, totalCreditCents: credit, transferIds: pending.map((t) => t.transferId) };
  }

  private view(t: Transfer): Json {
    return {
      transferId: t.transferId,
      provider: t.provider,
      direction: t.direction,
      network: t.network,
      amountCents: t.amountCents,
      currency: t.currency,
      connectorId: t.connectorId,
      accountId: t.accountId,
      description: t.description,
      status: t.status,
      failureCode: t.failureCode,
      failureReason: t.failureReason,
      expectedOn: t.expectedOn,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  }
}
