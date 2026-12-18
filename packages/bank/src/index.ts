/**
 * Autessa Bank accounts and Payments.
 *
 * A bank connection is a normal Autessa connector. People connect their banks on the Autessa Connectors tab, so there
 * is nothing here to link a bank, exchange a token or read one. A connection is used like any connector: by its owner,
 * by the people it is shared with, by the apps it is shared with (`connector.shareWithApp`), or by everyone when it is
 * shared with the whole company. This package reads the connections the caller may use
 * (`/autessa_poweruser/connectors/bank/*`) and the transfers on them (`/autessa_poweruser/payments/transfers/*`).
 *
 * Any credential that acts as a person works: an app credential (as its signed-in member, or as its visitor) or a
 * poweruser key (as its owner). A connection the caller may not use answers CONNECTOR_NOT_FOUND, as a missing one does.
 *
 * Full account numbers (`bank.authNumbers`) and moving money (`payments.*`) are script calls, never on this API.
 */
import { type AutessaClient, type ClientLike, resolveClient } from '@autessa/core';

/** The codes a bank or payments refusal carries, as `AutessaError.code`. */
export type BankErrorCode =
  | 'NOT_ENABLED'
  | 'NOT_ALLOWED'
  | 'CONNECTOR_NOT_FOUND'
  | 'NEEDS_RECONNECT'
  | 'PENDING_EXPIRATION'
  | 'NOT_READY'
  | 'CURSOR_RESET'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'TRANSFER_NOT_ENABLED'
  | 'DECLINED'
  | 'BAD_INPUT'
  | 'BANK_ERROR'
  | 'NOT_FOUND';

/** One account of a connection. Only the last 4 digits of the number, ever. */
export interface BankAccount {
  /** Autessa's account id (`ba_...`), used by every other call. */
  accountId: string;
  /** The last 4 digits. */
  mask: string | null;
  name: string | null;
  officialName: string | null;
  type: string | null;
  subtype: string | null;
}

export interface BankBalance {
  accountId: string;
  mask: string | null;
  currentCents: number | null;
  availableCents: number | null;
  currency: string | null;
}

export interface BankTransaction {
  transactionId: string;
  accountId: string | null;
  /** Positive is money out of the account. */
  amountCents: number;
  currency: string | null;
  date: string;
  authorizedDate: string | null;
  name: string | null;
  merchantName: string | null;
  pending: boolean;
  category: string | null;
  /** The bank's raw description of the transaction. */
  originalDescription: string | null;
  /** Owner of the account the transaction is on, if the bank reports one. */
  accountOwner: string | null;
  /** Name of the first counterparty (merchant, payer or payee). */
  counterparty: string | null;
}

export interface BankTransactionsPage {
  added: BankTransaction[];
  modified: BankTransaction[];
  /** Ids of transactions the bank removed. */
  removed: string[];
  /** Keep it, and pass it back as `cursor` next time. The cursor is yours: Autessa doesn't keep it for you. */
  nextCursor: string;
  hasMore: boolean;
}

export interface IdentityMatchQuery {
  /** The account to match against. */
  accountId: string;
  legalName?: string;
  email?: string;
  phone?: string;
  address?: Record<string, string>;
}

export interface IdentityMatchResult {
  accountId: string;
  /** 0-100 per field sent (`legalName`, `emailAddress`, `phoneNumber`, `address`). Never the bank's own data. */
  scores: Record<string, number>;
}

/** A bank connection the caller may use, from `bank.list()`. */
export interface BankConnection {
  /** The connector id (a sqid) to pass to the other calls. */
  connectorId: string;
  name: string;
  institutionName: string | null;
  /** HEALTHY, NEEDS_REAUTH, PENDING_EXPIRATION, ERROR or REVOKED. */
  status: string | null;
  lastErrorCode: string | null;
  linkedAt: string | null;
  lastSyncAt: string | null;
  /** Last 4 digits only. */
  accounts: BankAccount[];
  /** The person who connected it. */
  ownerId: string | null;
  /** PRIVATE, SPECIFIC_MEMBER or COMPANY, as for any connector. */
  sharingLevel: string | null;
}

export type TransferStatus =
  | 'AUTHORIZED'
  | 'DECLINED'
  | 'PENDING_FILE'
  | 'IN_FILE'
  | 'PENDING'
  | 'POSTED'
  | 'SETTLED'
  | 'FAILED'
  | 'RETURNED'
  | (string & {});

export interface PaymentTransfer {
  transferId: string;
  /** NACHA, MOOV, DWOLLA or PLAID_TRANSFER. */
  provider: string;
  direction: 'DEBIT' | 'CREDIT';
  network: string;
  amountCents: number;
  currency: string;
  connectorId: string;
  accountId: string;
  description: string | null;
  status: TransferStatus;
  failureCode: string | null;
  failureReason: string | null;
  expectedOn: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PaymentTransferEvent {
  eventId: number;
  transferId: string;
  type: string;
  status: string;
  code: string | null;
  at: string;
}

export interface PaymentTransferEventsPage {
  events: PaymentTransferEvent[];
  /** Pass back as `afterId` to read on from here. */
  nextAfterId: number;
}

/** The connector id: the sqid `list()` and `connector.listConnectors()` give, or the older numeric id. */
export type ConnectorId = number | string;

/** Every answer comes as `{ data }`. */
interface Wrapped<T> {
  data: T;
}

function connector(id: ConnectorId): number | string {
  if (id === undefined || id === null || String(id).trim() === '') throw new TypeError('connectorId is required.');
  return typeof id === 'number' ? id : String(id).trim();
}

/**
 * `connectors.bank.*`: reads of the bank connections the caller may use (owned by or shared with its person, shared
 * with its app, or shared with the company).
 *
 *   const bank = new Bank({ apiKey: appCredentialJwt });
 *   const [first] = await bank.list();
 *   const accounts = await bank.accounts(first.connectorId);
 */
export class Bank {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'bank');
  }

  private async call<T>(route: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.client.post<Wrapped<T>>(`/autessa_poweruser/connectors/bank/${route}`, body);
    return res.data;
  }

  /** The connections this caller may use, with their accounts. Pass their `connectorId` to the calls below. */
  async list(): Promise<BankConnection[]> {
    return this.call('list', {});
  }

  /** The connection's accounts. `refresh` asks the bank again instead of using the saved list. */
  async accounts(connectorId: ConnectorId, opts: { refresh?: boolean } = {}): Promise<BankAccount[]> {
    return this.call('accounts', { connectorId: connector(connectorId), ...(opts.refresh ? { refresh: true } : {}) });
  }

  /**
   * Balances as of the bank's last refresh, for every account or only `accountIds`. `live: true` asks the bank now:
   * it is slower and billed per call, so use it only when the latest number matters.
   */
  async balances(connectorId: ConnectorId, opts: { accountIds?: string[]; live?: boolean } = {}): Promise<BankBalance[]> {
    return this.call('balances', {
      connectorId: connector(connectorId),
      ...(opts.accountIds ? { accountIds: opts.accountIds } : {}),
      ...(opts.live ? { live: true } : {}),
    });
  }

  /**
   * One page of transactions. Start without a cursor, keep `nextCursor`, and call again while
   * `hasMore`. A `CURSOR_RESET` error means start again without one. `count` is 1-500 (default 100).
   */
  async transactionsSync(connectorId: ConnectorId, opts: { cursor?: string; count?: number } = {}): Promise<BankTransactionsPage> {
    return this.call('transactions/sync', {
      connectorId: connector(connectorId),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts.count !== undefined ? { count: opts.count } : {}),
    });
  }

  /** How well a name, email, phone or address matches the account's owner. Scores only. */
  async identityMatch(connectorId: ConnectorId, query: IdentityMatchQuery): Promise<IdentityMatchResult> {
    return this.call('identity/match', { ...query, connectorId: connector(connectorId) });
  }
}

/**
 * `payments.transfers.*`: the transfers on the bank connections the caller may use. Moving money is never an API
 * call: it is `payments.*` in a tool script, so there is no create here.
 *
 *   const payments = new Payments({ apiKey: appCredentialJwt });
 *   const recent = await payments.transfers.list({ limit: 20 });
 */
export class Payments {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'payments');
  }

  private async call<T>(route: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.client.post<Wrapped<T>>(`/autessa_poweruser/payments/transfers/${route}`, body);
    return res.data;
  }

  readonly transfers = {
    /** The transfers on connections the caller may use, newest first (`limit` 1-200, default 50). */
    list: (opts: { limit?: number } = {}): Promise<PaymentTransfer[]> =>
      this.call('list', opts.limit !== undefined ? { limit: opts.limit } : {}),
    /** One transfer, refreshed from its rail while it is still moving. */
    get: async (transferId: string): Promise<PaymentTransfer> => {
      if (!transferId) throw new TypeError('transferId is required.');
      return this.call('get', { transferId });
    },
    /** Status changes of those transfers after `afterId` (`limit` 1-500, default 100). */
    events: (opts: { afterId?: number; limit?: number } = {}): Promise<PaymentTransferEventsPage> =>
      this.call('events', {
        ...(opts.afterId !== undefined ? { afterId: opts.afterId } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      }),
  };
}
