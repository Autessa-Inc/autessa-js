import {
  AutessaError,
  type AutessaClient,
  type ClientLike,
  type ExternalAgentRouting,
  type Paginator,
  type PhoneNumber,
  type PhoneRouting,
  type PhoneSearchRequest,
  type PhoneSearchResponse,
  type PhoneWsClientMessage,
  type PhoneWsServerMessage,
  type PhoneWsStart,
  type PhoneWsMedia,
  type PhoneWsDtmf,
  type PhoneWsStop,
  type PhoneWsPrompt,
  type PhoneWsMark,
  resolveClient,
} from '@autessa/core';

export type {
  PhoneNumber,
  PhoneRouting,
  ExternalAgentRouting,
  PhoneWsServerMessage,
  PhoneWsClientMessage,
  PhoneWsStart,
  PhoneWsMedia,
  PhoneWsDtmf,
  PhoneWsStop,
  PhoneWsPrompt,
  PhoneWsMark,
} from '@autessa/core';

export interface SetupAssistantOptions {
  /** Route calls to an Autessa agent... */
  agentId?: string;
  /** ...or to your own agent over a websocket. */
  externalAgent?: ExternalAgentRouting;
  /** Preferred area code, for example `206`. */
  areaCode?: string;
  /** ISO country. Default `US`. */
  country?: string;
  /** Voice name for speech. */
  voice?: string;
  /** What callers hear first. */
  greeting?: string;
}

/**
 * Phone numbers for your agents. Autessa handles the call (telephony, speech, firewall
 * voice checks, redaction after the call); the brain is an Autessa agent or your own
 * agent over a websocket.
 *
 *   const phone = new Phone();
 *   const number = await phone.setupAssistant({ agentId: 'ag_123', areaCode: '206' });
 *   console.log(number.phoneNumber);
 */
export class Phone {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'phone');
  }

  /** Every number your company owns, across pages. */
  listNumbers(options: { limit?: number } = {}): Paginator<PhoneNumber> {
    return this.client.paginate<PhoneNumber>(
      { method: 'GET', path: '/clients/phone/numbers', query: { limit: options.limit } },
      { kind: 'cursor', itemsKey: 'items' },
    );
  }

  /** Numbers available to buy. */
  async searchNumbers(req: PhoneSearchRequest): Promise<NonNullable<PhoneSearchResponse['available']>> {
    const res = await this.client.post<PhoneSearchResponse>('/clients/phone/numbers/search', req);
    return res.available ?? [];
  }

  /** Buys a number (needs the Phone numbers permission, which a free key made by a company admin has), optionally routing it right away. */
  purchaseNumber(phoneNumber: string, routing?: PhoneRouting): Promise<PhoneNumber> {
    return this.client.post<PhoneNumber>('/clients/phone/numbers/purchase', { phoneNumber, ...(routing ? { routing } : {}) });
  }

  /** Changes where a number's calls go. */
  setRouting(numberId: string, routing: PhoneRouting): Promise<PhoneNumber> {
    return this.client.post<PhoneNumber>(`/clients/phone/numbers/${encodeURIComponent(numberId)}/routing`, routing);
  }

  /** Buys a number and routes it to an agent (Autessa or your own) in one step. */
  async setupAssistant(opts: SetupAssistantOptions): Promise<PhoneNumber> {
    if (!opts.agentId === !opts.externalAgent) {
      throw new AutessaError({
        status: 0,
        code: 'bad_request',
        message: 'setupAssistant needs exactly one of agentId or externalAgent.',
      });
    }
    const available = await this.searchNumbers({
      country: opts.country ?? 'US',
      ...(opts.areaCode ? { areaCode: opts.areaCode } : {}),
      capabilities: ['VOICE'],
      limit: 1,
    });
    const pick = available[0]?.phoneNumber;
    if (!pick) {
      throw new AutessaError({
        status: 404,
        code: 'no_numbers_available',
        message: `No numbers available${opts.areaCode ? ` in area code ${opts.areaCode}` : ''}. Try another area code.`,
      });
    }
    return this.purchaseNumber(pick, routingFor(opts));
  }

  /** Routes an existing number to your own agent over a websocket (`wss://`). */
  async connectExternalAgent(opts: { numberId: string } & ExternalAgentRouting): Promise<PhoneNumber> {
    const { numberId, ...externalAgent } = opts;
    if (!/^wss:\/\//i.test(externalAgent.url)) {
      throw new AutessaError({ status: 0, code: 'bad_request', message: 'The agent url must start with wss://.' });
    }
    return this.setRouting(numberId, { routingType: 'EXTERNAL_AGENT', externalAgent });
  }
}

function routingFor(opts: SetupAssistantOptions): PhoneRouting {
  const shared = { ...(opts.voice ? { voice: opts.voice } : {}), ...(opts.greeting ? { greeting: opts.greeting } : {}) };
  if (opts.agentId) return { routingType: 'AGENT', agentId: opts.agentId, ...shared };
  return { routingType: 'EXTERNAL_AGENT', externalAgent: opts.externalAgent!, ...shared };
}

// ---- Helpers for the external-agent websocket (your server side) ----

/** The code Autessa sends when a `transfer` is not on the company's or number's transfer allow-list. */
export const TRANSFER_NOT_ALLOWED = 'TRANSFER_NOT_ALLOWED';

/**
 * Autessa -> you: a request your agent sent was refused. The call continues and the
 * connection stays open. Today the one code is `TRANSFER_NOT_ALLOWED` (the `transfer {to}`
 * number is not on the allow-list).
 */
export interface PhoneWsError {
  event: 'error';
  code: typeof TRANSFER_NOT_ALLOWED | (string & {});
  message: string;
}

/** A refused transfer: `{event: "error", code: "TRANSFER_NOT_ALLOWED", message}`. */
export type PhoneWsTransferNotAllowed = PhoneWsError & { code: typeof TRANSFER_NOT_ALLOWED };

/** Every message Autessa sends to your websocket, including `error`. */
export type PhoneServerMessage = PhoneWsServerMessage | PhoneWsError;

const SERVER_EVENTS = ['start', 'media', 'dtmf', 'stop', 'prompt', 'mark', 'error'];

/**
 * Parses one message Autessa sends to your websocket. Throws on unknown input. An `error`
 * message is returned like any other (it never throws): the call goes on.
 */
export function parseServerMessage(data: string): PhoneServerMessage {
  const msg = JSON.parse(data) as { event?: unknown };
  if (!msg || typeof msg.event !== 'string' || !SERVER_EVENTS.includes(msg.event)) {
    throw new AutessaError({ status: 0, code: 'bad_message', message: `Unknown phone message: ${data.slice(0, 200)}` });
  }
  if (msg.event === 'error') {
    const e = msg as Partial<PhoneWsError>;
    return { event: 'error', code: typeof e.code === 'string' ? e.code : 'ERROR', message: typeof e.message === 'string' ? e.message : '' };
  }
  return msg as PhoneWsServerMessage;
}

/** True for the refused-transfer message. */
export function isTransferNotAllowed(msg: PhoneServerMessage | undefined): msg is PhoneWsTransferNotAllowed {
  return !!msg && msg.event === 'error' && (msg as PhoneWsError).code === TRANSFER_NOT_ALLOWED;
}

type Maybe = void | Promise<void>;

/** Callbacks for `createMessageHandler`. Every one is optional. */
export interface PhoneMessageHandlers {
  onStart?: (msg: PhoneWsStart) => Maybe;
  onMedia?: (msg: PhoneWsMedia) => Maybe;
  onDtmf?: (msg: PhoneWsDtmf) => Maybe;
  onStop?: (msg: PhoneWsStop) => Maybe;
  onPrompt?: (msg: PhoneWsPrompt) => Maybe;
  /** Playback reached a `mark` you sent: `name` is the one you gave it. */
  onMark?: (msg: PhoneWsMark) => Maybe;
  /**
   * A `transfer` was refused because the number is not on the allow-list. The call continues:
   * tell the caller, offer another option, or carry on.
   */
  onTransferNotAllowed?: (msg: PhoneWsTransferNotAllowed) => Maybe;
  /** Any other `error` message (and a refused transfer when `onTransferNotAllowed` is not set). */
  onError?: (msg: PhoneWsError) => Maybe;
}

/**
 * Routes each websocket message to its callback and returns the parsed message. Errors from
 * Autessa (like a refused transfer) go to a callback; they never throw or close the socket.
 *
 *   const handle = createMessageHandler({
 *     onPrompt: (m) => ...,
 *     onTransferNotAllowed: (m) => ws.send(encodeClientMessage(reply.text("I can't transfer you to that number."))),
 *   });
 *   ws.on('message', (data) => handle(String(data)));
 */
export function createMessageHandler(handlers: PhoneMessageHandlers): (data: string) => Promise<PhoneServerMessage> {
  return async (data) => {
    const msg = parseServerMessage(data);
    switch (msg.event) {
      case 'start':
        await handlers.onStart?.(msg as PhoneWsStart);
        break;
      case 'media':
        await handlers.onMedia?.(msg as PhoneWsMedia);
        break;
      case 'dtmf':
        await handlers.onDtmf?.(msg as PhoneWsDtmf);
        break;
      case 'stop':
        await handlers.onStop?.(msg as PhoneWsStop);
        break;
      case 'prompt':
        await handlers.onPrompt?.(msg as PhoneWsPrompt);
        break;
      case 'mark':
        await handlers.onMark?.(msg as PhoneWsMark);
        break;
      case 'error':
        if (isTransferNotAllowed(msg) && handlers.onTransferNotAllowed) await handlers.onTransferNotAllowed(msg);
        else await handlers.onError?.(msg as PhoneWsError);
        break;
    }
    return msg;
  };
}

/** Builders for the messages your agent sends back. */
export const reply = {
  /** AUDIO mode: 8 kHz mu-law audio, base64. */
  media: (payloadB64: string): PhoneWsClientMessage => ({ event: 'media', payloadB64 }),
  /** TEXT mode: what to say. */
  text: (text: string, final = true): PhoneWsClientMessage => ({ event: 'text', text, final }),
  /** Stop playing queued audio (barge-in). */
  clear: (): PhoneWsClientMessage => ({ event: 'clear' }),
  /** Ask to be told when playback reaches this point. */
  mark: (name: string): PhoneWsClientMessage => ({ event: 'mark', name }),
  transfer: (to: string): PhoneWsClientMessage => ({ event: 'transfer', to }),
  hangup: (): PhoneWsClientMessage => ({ event: 'hangup' }),
};

/** Serializes a reply for `ws.send()`. */
export function encodeClientMessage(msg: PhoneWsClientMessage): string {
  return JSON.stringify(msg);
}
