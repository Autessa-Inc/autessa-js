/**
 * Connect Autessa to any service that has an API, and call it with the sign-in handled for you.
 *
 * A **setup** says how to connect to one service (people sign in, a client ID and secret, a private key, an API key, or
 * a username and password) and can carry custom logic for a service with a twist. A **connection** is made with a setup.
 * Both are private to you until you share them. Autessa keeps the credential, renews it, and adds it to each request.
 *
 * Any credential that acts as a person works: a poweruser key (as its owner) or an app credential.
 */
import { type AutessaClient, type ClientLike, resolveClient } from '@autessa/core';

/**
 * How a setup connects. `SIGN_IN`: each person signs in (OAuth). `CLIENT_CREDENTIALS`: a client ID and secret get the
 * token. `SIGNED_KEY`: a private key gets it. `API_KEY`: a fixed key or token. `BASIC`: a username and password.
 */
export type ConnectMethod = 'SIGN_IN' | 'CLIENT_CREDENTIALS' | 'SIGNED_KEY' | 'API_KEY' | 'BASIC';
export type AccessLevel = 'READ' | 'WRITE' | 'PUBLISH' | 'ADMIN';

/** What a setup is made of. Which fields matter depends on `method`. */
export interface SetupInput {
  /** What to call it, usually the service. */
  name: string;
  /** Fixed once created. */
  method: ConnectMethod;
  /** Where the API is, starting with `https://`. Request paths are relative to it. */
  apiBaseUrl?: string | null;
  /** `SIGN_IN`: the address people sign in at. */
  authorizeUrl?: string | null;
  /** Where tokens come from. Optional when `script` defines `getToken`. */
  tokenUrl?: string | null;
  /** Separated by spaces. */
  scopes?: string | null;
  /** Extra parameters for the sign-in address. */
  authorizeParams?: Record<string, string> | null;
  /** Extra fields for the token request. */
  tokenParams?: Record<string, string> | null;
  /** The client ID, the signed key's issuer, or the username. */
  clientId?: string | null;
  /** How the client ID and secret are sent: in a header (`BASIC`, the default), in the form, or as a signed key. */
  clientAuth?: 'BASIC' | 'BODY' | 'SIGNED_KEY' | null;
  /** `SIGN_IN`: on by default. */
  usePkce?: boolean | null;
  subject?: string | null;
  audience?: string | null;
  keyId?: string | null;
  /** The header the credential goes in (default `Authorization`). */
  headerName?: string | null;
  /** What comes before the credential in the header (default `Bearer ` for `Authorization`). */
  headerPrefix?: string | null;
  /** The client secret, API key or password. Stored encrypted and never returned. */
  secret?: string;
  /** PEM, or a Google service account key file. Stored encrypted and never returned. */
  privateKey?: string;
  /** `API_KEY`, `BASIC` and `CLIENT_CREDENTIALS`: each person gives their own to `connect`, so the setup holds none. */
  ownCredentials?: boolean | null;
  /** For a service that asks for a certificate (mutual TLS): PEM with the certificate and its private key. Never returned. */
  clientCertificate?: string;
  /** On update: removes the saved certificate. */
  removeClientCertificate?: boolean;
  /** Custom logic: JavaScript that defines any of `signInUrl`, `getToken` and `prepareRequest`. */
  script?: string | null;
}

/** A setup. Its settings are present only if you can change it; the secret and key never are. */
export interface Setup extends Partial<Omit<SetupInput, 'secret' | 'privateKey' | 'clientCertificate' | 'removeClientCertificate'>> {
  providerId: string;
  name: string;
  method: ConnectMethod;
  ownerId: string | null;
  isOwner: boolean;
  currentUserAccessLevel: AccessLevel;
  hasSecret?: boolean | null;
  hasPrivateKey?: boolean | null;
  hasClientCertificate?: boolean | null;
  /** With `ownCredentials`: `connect` also needs a `clientId`. */
  needsClientId?: boolean | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** A connection made with a setup. */
export interface Connection {
  connectorId: string;
  connectorName: string;
  /** The setup it was made with, or null when that was deleted. */
  providerId: string | null;
  providerName: string | null;
  method: ConnectMethod | null;
  apiBaseUrl: string | null;
  /** True when it uses its owner's own key, password or client ID and secret. */
  ownCredentials?: boolean;
  scopes: string | null;
  ownerId: string | null;
  isActive: boolean;
  /** True when its owner has to connect it again; `needsReconnectReason` says why. */
  needsReconnect: boolean;
  needsReconnectReason: string | null;
  /** PRIVATE, SPECIFIC_MEMBER or COMPANY. */
  sharingLevel: string | null;
  currentUserAccessLevel: AccessLevel;
}

export interface ConnectResult {
  /** `SIGN_IN` setups: open this in a browser to finish. */
  authorizationUrl: string | null;
  /** Every other method: the finished connection. */
  connection: Connection | null;
}

/** Who to share with. `level: null` takes their access away. */
export interface AccessChange {
  principal: { type: 'USER' | 'TEAM' | 'ROLE'; id: string } | { type: 'COMPANY' };
  /** `READ` uses it, `WRITE` also changes it, `ADMIN` also shares it. */
  level: AccessLevel | null;
}

/** Your own, for a setup with `ownCredentials`. Stored encrypted and never returned. */
export interface OwnCredentials {
  /** Your client ID or username, when the setup's `needsClientId` is true. */
  clientId?: string;
  /** Your API key, password or client secret. */
  secret?: string;
}

/** A field (`value`) or a file (`content`) of a form. */
export interface FormPart {
  name: string;
  value?: string;
  content?: Uint8Array;
  fileName?: string;
  contentType?: string;
}

export interface ServiceRequest {
  /** Default `GET`. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** On the setup's API address, such as `/v2/devices`, or a full address on the same host. */
  path?: string;
  query?: Record<string, string | number | boolean>;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** A file as the whole body, instead of `body`. Up to 25 MB. */
  file?: Uint8Array;
  /** A form with files (multipart/form-data), instead of `body`. */
  form?: FormPart[];
  /** True to get a file back: read it with `bytes()`. */
  binary?: boolean;
  /** How long to wait for the service (default 60). */
  timeoutSeconds?: number;
}

/** The service's answer, whatever its status: check `ok`. */
export class ServiceResponse {
  constructor(
    readonly status: number,
    readonly headers: Record<string, string>,
    readonly body: string,
    /** `base64` when the request asked for a file. */
    readonly bodyEncoding: string | null = null,
  ) {}

  /** True for a 2xx status. */
  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  /** The body read as JSON. */
  json<T = unknown>(): T {
    return JSON.parse(this.body) as T;
  }

  /** The body as bytes. Ask for a file with `binary: true`. */
  bytes(): Uint8Array {
    if (this.bodyEncoding !== 'base64') return new TextEncoder().encode(this.body);
    return Uint8Array.from(atob(this.body), (c) => c.charCodeAt(0));
  }
}

const ROOT = '/autessa_poweruser/connectors';
const TYPE = { connectorType: 'CUSTOM_API' };

function id(value: string, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${what} is required.`);
  return value.trim();
}

function base64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/**
 *   const connectors = new Connectors({ apiKey: poweruserKey });
 *   const setup = await connectors.setups.create({
 *     name: 'NinjaOne', method: 'CLIENT_CREDENTIALS', apiBaseUrl: 'https://app.ninjarmm.com',
 *     tokenUrl: 'https://app.ninjarmm.com/ws/oauth/token', scopes: 'monitoring', clientId, secret,
 *   });
 *   const { connection } = await connectors.connect(setup.providerId);
 *   const res = await connectors.request(connection!.connectorId, { path: '/v2/devices' });
 *   if (res.ok) console.log(res.json());
 */
export class Connectors {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'connectors');
  }

  // Never retried: a request that timed out may still have reached the service, or made the connection.
  private once<T>(route: string, body: unknown, timeoutMs?: number): Promise<T> {
    return this.client.post<T>(`${ROOT}/${route}`, body, { idempotencyKey: false, ...(timeoutMs ? { timeoutMs } : {}) });
  }

  /** The connections you can use. */
  async list(): Promise<Connection[]> {
    return (await this.client.post<{ connectors?: Connection[] }>(`${ROOT}/all`, TYPE)).connectors ?? [];
  }

  async get(connectorId: string): Promise<Connection> {
    const body = { ...TYPE, connectorId: id(connectorId, 'connectorId') };
    return (await this.client.post<{ connector: Connection }>(`${ROOT}/get`, body)).connector;
  }

  /** Connects with a setup. A `SIGN_IN` setup gives an address to open in a browser; every other method connects now. */
  async connect(providerId: string, opts: { name?: string } & OwnCredentials = {}): Promise<ConnectResult> {
    return connected(await this.once('custom-api/connect', {
      providerId: id(providerId, 'providerId'),
      ...(opts.name ? { connectorName: opts.name } : {}),
      ...own(opts),
    }));
  }

  /** Connects again, keeping the connection's ID and sharing. Only its owner can. */
  async reconnect(connectorId: string, credentials: OwnCredentials = {}): Promise<ConnectResult> {
    return connected(await this.once('custom-api/reconnect', { connectorId: id(connectorId, 'connectorId'), ...own(credentials) }));
  }

  /** Renames a connection, or turns it on or off. */
  async update(connectorId: string, change: { name?: string; isActive?: boolean }): Promise<Connection> {
    const res = await this.client.post<{ connector: Connection }>(`${ROOT}/custom-api/update`, {
      connectorId: id(connectorId, 'connectorId'),
      ...(change.name !== undefined ? { connectorName: change.name } : {}),
      ...(change.isActive !== undefined ? { isActive: change.isActive } : {}),
    });
    return res.connector;
  }

  async delete(connectorId: string): Promise<void> {
    await this.client.post(`${ROOT}/delete`, { ...TYPE, connectorId: id(connectorId, 'connectorId') });
  }

  /**
   * Calls the service through a connection. Autessa adds the credential, renews it when needed, and applies the setup's
   * custom logic. The answer has the service's own status; only a failure to reach it throws.
   */
  async request(connectorId: string, request: ServiceRequest = {}): Promise<ServiceResponse> {
    const { file, form, binary, ...rest } = request;
    const files = {
      ...(file ? { bodyBase64: base64(file) } : {}),
      ...(form ? { form: form.map(({ content, ...part }) => (content ? { ...part, contentBase64: base64(content) } : part)) } : {}),
      ...(binary ? { responseEncoding: 'base64' } : {}),
    };
    const res = await this.once<{ status: number; headers?: Record<string, string>; body?: string; bodyEncoding?: string }>(
      'custom-api/request',
      { ...rest, ...files, connectorId: id(connectorId, 'connectorId') },
      ((request.timeoutSeconds ?? 60) + 30) * 1000,
    );
    return new ServiceResponse(res.status, res.headers ?? {}, res.body ?? '', res.bodyEncoding ?? null);
  }

  /** Shares a connection, or takes access away. `replace` also removes everyone you don't name. */
  async share(connectorId: string, changes: AccessChange[], opts: { replace?: boolean } = {}): Promise<void> {
    await this.setAccess({ connectorId: id(connectorId, 'connectorId') }, changes, opts);
  }

  private async setAccess(target: Record<string, string>, changes: AccessChange[], opts: { replace?: boolean }): Promise<void> {
    await this.once('custom-api/set-access', { ...target, changes, mode: opts.replace ? 'REPLACE' : 'MERGE' });
  }

  /** How to connect to each service. */
  readonly setups = {
    /** The setups you can use: yours and the ones shared with you. */
    list: async (): Promise<Setup[]> =>
      (await this.client.post<{ providers?: Setup[] }>(`${ROOT}/custom-api/setup-list`, {})).providers ?? [],
    /** The redirect (callback) address to register at a service people sign in to. */
    redirectUrl: async (): Promise<string> =>
      (await this.client.post<{ redirectUrl: string }>(`${ROOT}/custom-api/setup-list`, {})).redirectUrl,
    get: async (providerId: string): Promise<Setup> =>
      (await this.client.post<{ provider: Setup }>(`${ROOT}/custom-api/setup-get`, { providerId: id(providerId, 'providerId') })).provider,
    create: async (setup: SetupInput): Promise<Setup> =>
      (await this.once<{ provider: Setup }>('custom-api/setup-create', setup)).provider,
    /**
     * Saves a setup. Send every setting: one you leave out is cleared, except `secret`, `privateKey`
     * and `clientCertificate`. Changing the token address, API address or script needs the secret or key again, and people who signed in sign in again.
     */
    update: async (providerId: string, setup: SetupInput): Promise<Setup> =>
      (await this.once<{ provider: Setup }>('custom-api/setup-update', { ...setup, providerId: id(providerId, 'providerId') })).provider,
    /** Deletes a setup you own. Connections made with it stop working. */
    delete: async (providerId: string): Promise<void> => {
      await this.client.post(`${ROOT}/custom-api/setup-delete`, { providerId: id(providerId, 'providerId') });
    },
    /** Shares a setup, or takes access away. `READ` lets people connect with it; nobody sees the saved secret or key. */
    share: (providerId: string, changes: AccessChange[], opts: { replace?: boolean } = {}): Promise<void> =>
      this.setAccess({ providerId: id(providerId, 'providerId') }, changes, opts),
  };
}

function own(c: OwnCredentials): OwnCredentials {
  return { ...(c.clientId ? { clientId: c.clientId } : {}), ...(c.secret ? { secret: c.secret } : {}) };
}

function connected(res: { authorizationUrl?: string | null; connector?: Connection | null }): ConnectResult {
  return { authorizationUrl: res.authorizationUrl ?? null, connection: res.connector ?? null };
}
