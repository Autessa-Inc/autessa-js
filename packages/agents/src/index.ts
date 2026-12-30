import {
  AutessaError,
  BudgetError,
  BUDGET_HINT,
  type AgentFirewallNotes,
  type AutessaClient,
  type ClientLike,
  resolveClient,
} from '@autessa/core';

/** One part of a turn's input, as the agent API takes it. */
export type AgentInput =
  | { inputType: 'TEXT'; content: string }
  | { inputType: 'IMAGE' | 'FILE'; s3Uri?: string; mimeType?: string; directUrl?: string }
  | { inputType: 'AUDIO'; base64EncodedData?: string; s3Uri?: string; audioFormat?: string; transcription?: string }
  | { inputType: 'IMAGE_URL' | 'FILE_URL'; url: string; mimeType?: string; isS3Uri?: boolean };

/** One part of the agent's reply. */
export interface AgentOutput {
  outputType: 'TEXT' | 'AUDIO' | string;
  content?: string;
  base64Audio?: string;
  transcription?: string;
  sampleRate?: number;
  [k: string]: unknown;
}

export interface CreateOptions {
  /**
   * Your own ID for the person who uses the agent, at most 200 characters. They then stay the same person in all their
   * conversations: they can verify with the authenticator app they set up under this ID, and wrong answers, lockouts and
   * limits for each person count for them. Without it, each conversation counts by itself. It can't change later in the
   * conversation. Send it only from your own server, with an API key that isn't allowed on any website: anything else is
   * refused (400). Not the same as `externalId`, which only reaches the agent's tools.
   */
  subjectId?: string;
}

export interface StartOptions extends CreateOptions {
  /** The deployed agent's id. Your key must be allowed to use it. */
  agentId: string;
  /** The first user message. */
  message: string | AgentInput[];
  /** Your own id for the conversation. The agent's tools see it as the `externalId` environment variable. */
  externalId?: string;
  /** Extra values the agent's tools see as environment variables (strings). */
  metadata?: Record<string, string | number | boolean>;
}

export interface SendOptions {
  /** Values the agent's tools see as environment variables on this turn. */
  environmentVariables?: Record<string, string>;
  /** Values for the agent's prompt template variables. */
  promptTemplateVariables?: Record<string, string>;
  /** `AUDIO` asks for spoken output. Default TEXT. */
  outputMode?: 'TEXT' | 'AUDIO';
}

/** The agent's answer to one turn. */
export interface AgentReply {
  conversationId: string;
  /** The text of the reply (every TEXT part, joined). */
  reply: string;
  /** Every part of the reply, as sent. */
  output: AgentOutput[];
  agentId?: string;
  agentName?: string;
  agentInvocationId?: string;
  responseId?: string;
  /** Set when the agent asks the caller to verify themselves before a tool runs. */
  authChallengeRequest?: { challengeId?: string; methods?: string[]; prompt?: string; masked?: boolean; toolDisplayName?: string };
  /** What the agent's firewall did that the reply doesn't show: it blocked the message, or a tool call waits for a company admin. */
  firewall?: AgentFirewallNotes;
  /** The full response, for fields this package doesn't name. */
  raw: Record<string, unknown>;
}

export type ConversationStatus = 'IN_PROGRESS' | 'CLOSED' | 'NOT_FOUND';

export interface UploadResult {
  /** Pass this in an input part (`{ inputType: 'FILE', s3Uri, mimeType }`). */
  s3Uri: string;
  mimeType?: string;
}

export interface UploadOptions {
  /** File extension without the dot, for example `pdf` or `png`. */
  fileExtension?: string;
  /** The Content-Type to upload with when the link doesn't name one. */
  contentType?: string;
}

type Json = Record<string, unknown>;

/** A 200 that carries `errors` or `billingStop` is still a failure. */
function check<T extends Json>(body: T, what: string): T {
  const stop = body['billingStop'] as { message?: string; reason?: string } | undefined | null;
  if (stop) {
    throw new BudgetError({ status: 402, code: String(stop.reason ?? 'BUDGET_EXCEEDED'), message: stop.message ?? 'This account is out of credit.', hint: BUDGET_HINT });
  }
  const errors = body['errors'];
  if (Array.isArray(errors) && errors.length) {
    throw new AutessaError({ status: 200, code: 'request_failed', message: `${what}: ${errors.map(String).join('; ')}`, details: { errors } });
  }
  return body;
}

function inputOf(message: string | AgentInput[]): AgentInput[] {
  return typeof message === 'string' ? [{ inputType: 'TEXT', content: message }] : message;
}

function replyOf(conversationId: string, body: Json): AgentReply {
  const output = (Array.isArray(body['output']) ? body['output'] : []) as AgentOutput[];
  const text = output.filter((o) => (o.outputType ?? 'TEXT') === 'TEXT' && typeof o.content === 'string').map((o) => o.content).join('');
  const pick = <K extends keyof AgentReply>(k: K): Partial<AgentReply> => (body[k] !== undefined && body[k] !== null ? { [k]: body[k] } : {});
  return {
    conversationId,
    reply: text,
    output,
    ...pick('agentId'),
    ...pick('agentName'),
    ...pick('agentInvocationId'),
    ...pick('responseId'),
    ...pick('authChallengeRequest'),
    ...pick('firewall'),
    raw: body,
  };
}

/**
 * Talk to your deployed Autessa agents.
 *
 *   const agents = new Agents();
 *   const { conversationId, reply } = await agents.start({ agentId: 'ag_123', message: 'Where is order 1042?' });
 *   const next = await agents.send(conversationId, 'Thanks. Can I change the address?');
 *
 * The agent's own firewall applies on the server.
 */
export class Agents {
  readonly client: AutessaClient;
  /** The agent each conversation belongs to: every call needs it as `?resourceId=`. */
  private readonly agentOf = new Map<string, string>();

  private readonly fetchFn: typeof fetch;

  /** `options.fetch` replaces the fetch used for presigned uploads (tests, proxies). */
  constructor(client?: ClientLike, options: { fetch?: typeof fetch } = {}) {
    this.client = resolveClient(client, 'agents');
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private agentFor(conversationId: string, agentId?: string): string {
    const id = agentId ?? this.agentOf.get(conversationId);
    if (!id) {
      throw new AutessaError({ status: 0, code: 'missing_agent_id', message: `Pass the agentId for conversation ${conversationId}: this client didn't start it.` });
    }
    this.agentOf.set(conversationId, id);
    return id;
  }

  private post(path: string, agentId: string, body: Json, what: string): Promise<Json> {
    return this.client.request<Json>({ method: 'POST', path, body: { agentId, ...body }, resourceId: agentId }).then((b) => check(b ?? {}, what));
  }

  /** Opens a conversation with no turn yet. Returns its id. `subjectId` says who uses the agent. */
  async create(agentId: string, options: CreateOptions = {}): Promise<string> {
    const { subjectId } = options;
    const body = await this.post('/clients/agents/execute-create', agentId, subjectId ? { subjectId } : {}, 'Could not start the conversation');
    const id = body['conversationId'];
    if (typeof id !== 'string' || !id) throw new AutessaError({ status: 200, code: 'invalid_response', message: 'execute-create did not return a conversationId.' });
    this.agentOf.set(id, agentId);
    return id;
  }

  /** Starts a conversation and sends the first message. */
  async start(opts: StartOptions): Promise<AgentReply> {
    const conversationId = await this.create(opts.agentId, opts);
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.metadata ?? {})) env[k] = String(v);
    if (opts.externalId !== undefined) env['externalId'] = opts.externalId;
    return this.send(conversationId, opts.message, Object.keys(env).length ? { environmentVariables: env } : {}, opts.agentId);
  }

  /** Sends one turn and returns the agent's reply. */
  async send(conversationId: string, message: string | AgentInput[], options: SendOptions = {}, agentId?: string): Promise<AgentReply> {
    const id = this.agentFor(conversationId, agentId);
    const body = await this.post('/clients/agents/execute', id, {
      conversationId,
      input: inputOf(message),
      ...(options.environmentVariables ? { environmentVariables: options.environmentVariables } : {}),
      ...(options.promptTemplateVariables ? { promptTemplateVariables: options.promptTemplateVariables } : {}),
      ...(options.outputMode ? { executionOutputMode: options.outputMode } : {}),
    }, 'The agent could not answer');
    return replyOf(conversationId, body);
  }

  /** The conversation's record (channel, dates, evaluations). */
  async get(conversationId: string, agentId?: string): Promise<Json> {
    const body = await this.post('/clients/agents/conversation', this.agentFor(conversationId, agentId), { conversationId }, 'Could not read the conversation');
    return (body['conversation'] as Json | undefined) ?? body;
  }

  /** IN_PROGRESS, CLOSED or NOT_FOUND. */
  async status(conversationId: string, agentId?: string): Promise<ConversationStatus> {
    const body = await this.post('/clients/agents/conversation-status', this.agentFor(conversationId, agentId), { conversationId }, 'Could not read the conversation status');
    return String(body['status'] ?? 'NOT_FOUND') as ConversationStatus;
  }

  /** Ends the conversation. */
  async close(conversationId: string, agentId?: string): Promise<void> {
    await this.post('/clients/agents/execute-close', this.agentFor(conversationId, agentId), { conversationId }, 'Could not close the conversation');
  }

  /** Reopens a closed conversation. Returns its status. */
  async revive(conversationId: string, agentId?: string): Promise<string> {
    const body = await this.post('/clients/agents/revive-conversation', this.agentFor(conversationId, agentId), { conversationId }, 'Could not reopen the conversation');
    return String(body['status'] ?? '');
  }

  /** Uploads a file the agent can read. Put the result in a turn: `{ inputType: 'FILE', ...result }`. */
  uploadFile(agentId: string, data: Uint8Array | Blob | string, options: UploadOptions = {}): Promise<UploadResult> {
    return this.upload('/clients/agents/generate-file-upload-link', agentId, data, options, 'application/octet-stream');
  }

  /** Uploads an image. Put the result in a turn: `{ inputType: 'IMAGE', ...result }`. */
  uploadImage(agentId: string, data: Uint8Array | Blob, options: UploadOptions = {}): Promise<UploadResult> {
    return this.upload('/clients/agents/generate-image-upload-link', agentId, data, options, 'image/png');
  }

  /** Uploads audio. Put the result in a turn: `{ inputType: 'AUDIO', s3Uri }`. */
  uploadAudio(agentId: string, data: Uint8Array | Blob, options: UploadOptions = {}): Promise<UploadResult> {
    return this.upload('/clients/agents/generate-audio-upload-link', agentId, data, options, 'audio/wav');
  }

  private async upload(path: string, agentId: string, data: Uint8Array | Blob | string, options: UploadOptions, fallbackType: string): Promise<UploadResult> {
    const link = await this.post(path, agentId, options.fileExtension ? { fileExtension: options.fileExtension } : {}, 'Could not get an upload link');
    const uploadUrl = link['uploadUrl'];
    const s3Uri = link['s3Uri'];
    if (typeof uploadUrl !== 'string' || typeof s3Uri !== 'string') {
      throw new AutessaError({ status: 200, code: 'invalid_response', message: 'The upload link response had no uploadUrl or s3Uri.' });
    }
    // The link is signed for one Content-Type: the one it names, else the caller's.
    const mimeType = typeof link['mimeType'] === 'string' && link['mimeType'] ? (link['mimeType'] as string) : options.contentType ?? fallbackType;
    // A presigned link: no Autessa key goes with it, only the Content-Type it was signed for.
    const res = await this.fetchFn(uploadUrl, { method: 'PUT', body: data as BodyInit, headers: { 'Content-Type': mimeType } });
    if (!res.ok) {
      throw new AutessaError({ status: res.status, code: 'upload_failed', message: `The upload was refused (${res.status}). Upload links expire; get a new one and try again.` });
    }
    return { s3Uri, mimeType };
  }

  /** A conversation you can keep sending to: `const c = await agents.conversation(agentId); await c.send('Hi')`. */
  async conversation(agentId: string, options: CreateOptions = {}): Promise<Conversation> {
    return new Conversation(this, agentId, await this.create(agentId, options));
  }
}

/** One conversation with one agent. */
export class Conversation {
  constructor(
    private readonly agents: Agents,
    readonly agentId: string,
    readonly id: string,
  ) {}

  /** Sends a turn and returns the reply text. The full reply is on `last`. */
  async send(message: string | AgentInput[], options: SendOptions = {}): Promise<string> {
    this.last = await this.agents.send(this.id, message, options, this.agentId);
    return this.last.reply;
  }

  /** The last full reply. */
  last: AgentReply | undefined;

  status(): Promise<ConversationStatus> {
    return this.agents.status(this.id, this.agentId);
  }

  close(): Promise<void> {
    return this.agents.close(this.id, this.agentId);
  }
}
