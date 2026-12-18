import {
  AutessaError,
  type AutessaClient,
  type ClientLike,
  resolveClient,
  bytesToBase64,
  type FirewallChallenge,
  type FirewallChallengeStartRequest,
  type FirewallChallengeStartResponse,
  type FirewallChallengeVerifyRequest,
  type FirewallChallengeVerifyResponse,
  type FirewallDashboardResponse,
  type FirewallDisclosuresResponse,
  type FirewallEventsResponse,
  type FirewallEvent,
  type FirewallInspectRequest,
  type FirewallInspectResponse,
  type FirewallTotpConfirmResponse,
  type FirewallTotpEnrollResponse,
  type FirewallTotpRemoveResponse,
  type FirewallTotpStatusResponse,
  type FirewallVoiceScoreResponse,
  type FirewallWordOfDayResponse,
  type FirewallFinding,
  type FirewallFindingDetail,
  type FirewallAnomalySignal,
  type FirewallDisclosureSignal,
  type FirewallToolDefinition,
  type FirewallToolPinList,
  type FirewallProfile,
  type FirewallTimings,
  type ToolDefinitionFindingKind,
} from '@autessa/core';
import { rememberPhase, decide } from './decision';
import { FirewallSessions, isSignedSessionId, type FirewallSessionOptions } from './sessions';

export {
  decide,
  stops,
  failModeApplies,
  DEFAULT_SAFE_REPLY,
  type DecidableVerdict,
  type DecideOptions,
  type FirewallDecision,
  type FirewallHold,
} from './decision';
export { FirewallSessions, isSignedSessionId, type FirewallSessionOptions } from './sessions';
export { checkConversationId } from './conversation';

export type {
  FirewallToolDefinition,
  FirewallToolPin,
  FirewallToolPinList,
  FirewallFindingDetail,
  FirewallAnomalySignal,
  FirewallDisclosureSignal,
  FirewallProfile,
  FirewallTimings,
  ToolDefinitionFindingKind,
  FirewallFinding,
  FirewallChallenge,
  FirewallChallengeStartRequest,
  FirewallChallengeStartResponse,
  FirewallChallengeVerifyRequest,
  FirewallChallengeVerifyResponse,
  FirewallVoiceScoreResponse,
  FirewallEvent,
  FirewallDashboardResponse,
  FirewallInstruction,
  FirewallCheckResult,
} from '@autessa/core';

/** Where in a turn the check runs. */
export type Phase = FirewallInspectRequest['phase'] | 'TOOL_DEFINITIONS';

/** A request to `inspect()`, including the `TOOL_DEFINITIONS` phase, `tools` and `profile`. */
export type InspectRequest = Omit<FirewallInspectRequest, 'phase'> & {
  phase: Phase;
  /** Tool definitions to check (phase `TOOL_DEFINITIONS`, at most 200). */
  tools?: FirewallToolDefinition[];
  /** Which detection layers run: `fast`, `balanced` or `thorough`. */
  profile?: FirewallProfile;
};

/** A finding, with the tool-definition fields `kind`, `toolName`, `server` and `policyAction`. */
export type Finding = FirewallFinding & FirewallFindingDetail & { kind?: ToolDefinitionFindingKind | string };

/** The verdict from `inspect()`. */
export type InspectResponse = Omit<FirewallInspectResponse, 'action' | 'findings' | 'reasons' | 'eventId'> & {
  /** `ALLOW`, `FLAG`, `CHALLENGE`, `REQUIRE_APPROVAL` or `BLOCK`. A newer server can send one this SDK doesn't know. */
  action?: FirewallAction;
  /**
   * Why, as reason codes (for example `PROMPT_INJECTION`). Codes are open-ended strings; new ones are added over
   * time. Among them: `TOOL_WITHHELD` (BLOCK: a TOOL_CALL for a tool the TOOL_DEFINITIONS check withheld earlier in
   * this session) and `APPROVAL_REJECTED` (BLOCK: an admin rejected this exact call; tell the person it was rejected).
   */
  reasons?: string[];
  findings?: Finding[];
  /**
   * The recorded event, when one was recorded. On `REQUIRE_APPROVAL` it is the **approval ID**: the request an admin
   * approves or rejects. Retrying the same held call (same session, tool and arguments) returns the same `eventId`
   * while the request is waiting, so a retry doesn't create a second request.
   */
  eventId?: string;
  /**
   * Advice about this request, as plain sentences for your logs, when a check the policy turns on can't work with
   * what was sent (for example per-person checks with no `subjectId`). Absent (or null) when there is none. The
   * decision is not affected. The SDK also logs each distinct warning once per process with `console.warn`.
   */
  warnings?: string[] | null;
  /**
   * TOOL_DEFINITIONS: tools to withhold from the agent when the verdict is enforced, as `server/name` (or `name`).
   * A later TOOL_CALL for one of them in the same session is a BLOCK with reason `TOOL_WITHHELD`.
   */
  withheldTools?: string[];
  /** The profile the check ran with (`FAST`, `BALANCED` or `THOROUGH`). */
  profile?: string;
  /** How long the check took, in milliseconds, overall and per layer. */
  timingsMs?: FirewallTimings;
  anomaly?: FirewallAnomalySignal;
  disclosure?: FirewallDisclosureSignal;
  /** The policy's reply to show the user instead, when the server sends one. */
  safeReply?: string;
  /** The text with personal data masked, when the server sends one. */
  redactedText?: string;
};

/** What the policy says to do. */
export type FirewallAction = NonNullable<FirewallInspectResponse['action']> | (string & {});

export interface InspectOptions {
  signal?: AbortSignal;
}

/**
 * Options for the `check*` calls: any other `inspect` field (`subjectId`, `policyName`, `profile`,
 * `toolType`, `origin` and so on), plus `signal`.
 */
export type CheckOptions = InspectOptions & Partial<Omit<InspectRequest, 'sessionId' | 'phase'>>;

/**
 * The challenge to answer: the `CHALLENGE` verdict from `inspect()` (or any `check*` call), its `challenge`, or the
 * challenge ID on its own.
 */
export type ChallengeSource =
  | { challenge?: Pick<FirewallChallenge, 'challengeId'> | null }
  | Pick<FirewallChallenge, 'challengeId'>
  | string;

/** Options for `handleChallenge`. */
export interface HandleChallengeOptions {
  /**
   * The answer was spoken and transcribed (a voice agent). It is then sent as both `answer` and `transcript`, so a
   * spoken word of the day is matched as speech. Default false: a typed answer.
   */
  spoken?: boolean;
  /** Which of the challenge's `methods` the answer is for. Default: the server tries the challenge's methods. */
  method?: FirewallChallengeVerifyRequest['method'];
  signal?: AbortSignal;
}

/** What `handleChallenge` found. It never includes the answer. */
export interface ChallengeResult {
  /**
   * The answer was accepted. Run the original request again (the same `check*` call, with the same conversation id)
   * and do what the new verdict says. Never skip that second check: passing the challenge doesn't by itself allow
   * the step.
   */
  passed: boolean;
  /** The server's status: `PASSED`, `FAILED`, `LOCKED` or `PENDING`. */
  status: NonNullable<FirewallChallengeVerifyResponse['status']>;
  /** Too many wrong answers: verification is paused for this session. Don't ask again; stop the turn. */
  locked: boolean;
  /** `PUSH_APPROVE`: still waiting for the person to approve on their phone. Ask again later. */
  pending: boolean;
  /** Wrong answers left before the session is locked, when the server counts them. */
  attemptsLeft?: number;
  /** The challenge that was answered. */
  challengeId: string;
}

/** Audio to score: base64, raw bytes, or a URL the service can fetch. */
export type VoiceInput =
  | { audioB64: string; audioFormat?: 'pcm16_16k' | 'wav' }
  | { audio: Uint8Array | Blob; audioFormat?: 'pcm16_16k' | 'wav'; filename?: string }
  | { fileUrl: string };

export interface FirewallOptions {
  /** How conversation ids become signed session ids. */
  sessions?: FirewallSessionOptions;
}

/**
 * The AI Application Firewall. Check every point of a turn (user input, tool call,
 * tool result, final reply, caller voice) and do what the answer says.
 *
 *   const firewall = new Firewall();
 *   const verdict = await firewall.checkInput('support-chat-42', text, { subjectId: user.id });
 *   const d = decide(verdict);
 *   if (!d.proceed) return d.reply;
 *
 * Give every check your own conversation id, from your server's records, and the same `subjectId`. The SDK turns it
 * into a signed session id, so nobody can pick or fake another conversation's. A placeholder such as `demo` and an id
 * under 8 bytes are refused.
 */
export class Firewall {
  readonly client: AutessaClient;

  /** The signed session ids. Every check uses it for you. */
  readonly sessions: FirewallSessions;

  /** Caller verification: start a challenge, then verify the caller's answer. */
  readonly challenge: {
    start(req: FirewallChallengeStartRequest, options?: InspectOptions): Promise<FirewallChallengeStartResponse>;
    verify(req: FirewallChallengeVerifyRequest, options?: InspectOptions): Promise<FirewallChallengeVerifyResponse>;
  };

  /** Authenticator-app (TOTP) enrollment for callers. */
  readonly totp: {
    enroll(subjectId: string, label?: string): Promise<FirewallTotpEnrollResponse>;
    confirm(subjectId: string, code: string): Promise<FirewallTotpConfirmResponse>;
    status(subjectId: string): Promise<FirewallTotpStatusResponse>;
    remove(subjectId: string): Promise<FirewallTotpRemoveResponse>;
  };

  constructor(client?: ClientLike, options: FirewallOptions = {}) {
    this.client = resolveClient(client, 'firewall');
    this.sessions = new FirewallSessions(this.client, options.sessions);
    const c = this.client;
    this.challenge = {
      start: (req, options = {}) =>
        this.inSession(req, (r) => c.post<FirewallChallengeStartResponse>('/clients/aaf/challenge/start', r, signalOf(options)), options.signal),
      verify: (req, options = {}) =>
        c.post<FirewallChallengeVerifyResponse>('/clients/aaf/challenge/verify', req, signalOf(options)),
    };
    this.totp = {
      enroll: (subjectId, label) =>
        c.post<FirewallTotpEnrollResponse>('/clients/aaf/totp/enroll', { subjectId, ...(label ? { label } : {}) }),
      confirm: (subjectId, code) => c.post<FirewallTotpConfirmResponse>('/clients/aaf/totp/confirm', { subjectId, code }),
      status: (subjectId) => c.get<FirewallTotpStatusResponse>(`/clients/aaf/totp/${encodeURIComponent(subjectId)}`),
      remove: (subjectId) => c.delete<FirewallTotpRemoveResponse>(`/clients/aaf/totp/${encodeURIComponent(subjectId)}`),
    };
  }

  /**
   * Checks one point of a turn. Pass the verdict to `decide()` for what to do, or to `stops()` for a yes or no.
   * `sessionId` is your conversation id, or an id that is already signed.
   *
   * An answer that isn't a verdict (empty, with no action, or carrying errors) throws an `AutessaError` with code
   * `BAD_RESPONSE`. Treat that step as blocked: `failModeApplies()` is false for it.
   */
  async inspect(req: InspectRequest, options: InspectOptions = {}): Promise<InspectResponse> {
    const verdict = await this.inSession(req, (r) =>
      this.client.post<InspectResponse>('/clients/aaf/inspect', r, signalOf(options)),
      options.signal,
    );
    requireVerdict(verdict);
    // Remember which phase was checked, so stops(verdict) and decide(verdict) know it. The verdict's own (enumerable)
    // fields are unchanged.
    rememberPhase(verdict, req.phase);
    logWarningsOnce(verdict);
    return verdict;
  }

  /** Sends `req` with its conversation id turned into a signed session id. An expired id is replaced once. */
  private async inSession<R extends { sessionId?: string; subjectId?: string }, T>(
    req: R,
    send: (req: R) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const conversationId = req.sessionId as string;
    const sessionId = await unlessAborted(this.sessions.get(conversationId, req.subjectId), signal);
    try {
      return await send({ ...req, sessionId });
    } catch (err) {
      const expired = err instanceof AutessaError && err.code === 'SESSION_EXPIRED';
      if (!expired || isSignedSessionId(conversationId)) throw err;
      return send({ ...req, sessionId: await unlessAborted(this.sessions.renew(conversationId, req.subjectId, sessionId), signal) });
    }
  }

  /** Checks what the user said (USER_INPUT). */
  checkInput(sessionId: string, text: string, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'USER_INPUT', { text }, options);
  }

  /** Checks your agent's reply before the user sees it (FINAL_RESPONSE). */
  checkOutput(sessionId: string, text: string, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'FINAL_RESPONSE', { text }, options);
  }

  /** Checks a tool call before it runs (TOOL_CALL). */
  checkToolCall(sessionId: string, toolName: string, args: Record<string, unknown> = {}, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_CALL', { toolName, args }, options);
  }

  /** Checks what a tool returned before the model sees it (TOOL_RESULT). */
  checkToolResult(sessionId: string, toolName: string, result: unknown, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_RESULT', { toolName, result } as Partial<InspectRequest>, options);
  }

  /**
   * Checks the tools your agent can call, before it uses them (TOOL_DEFINITIONS, preview). Findings flag
   * poisoned or hidden instructions, too-wide permissions, and definitions that changed since the firewall
   * first saw them (pinned per server and name).
   *
   *   const v = await firewall.checkToolDefinitions('conv-1', tools);
   *   const hidden = withheldToolNames(v, tools);
   */
  checkToolDefinitions(sessionId: string, tools: FirewallToolDefinition[], options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_DEFINITIONS', { tools }, options);
  }

  /** Checks caller audio for a cloned or synthetic voice (VOICE). Raw bytes are base64-encoded for you. */
  checkVoice(
    sessionId: string,
    audio: Uint8Array | string,
    options: CheckOptions & { audioFormat?: 'pcm16_16k' | 'wav' } = {},
  ): Promise<InspectResponse> {
    const { audioFormat = 'pcm16_16k', ...rest } = options;
    const audioB64 = typeof audio === 'string' ? audio : bytesToBase64(audio);
    return this.check(sessionId, 'VOICE', { audioB64, audioFormat } as Partial<InspectRequest>, rest);
  }

  /**
   * Answers a challenge: sends the person's answer to `challenge/verify` and says whether it passed.
   *
   * Use it when a check returns `CHALLENGE`, at any point of a turn (`USER_INPUT`, `TOOL_CALL` and so on):
   * show `verdict.challenge.prompt`, collect the answer **outside the conversation** (your own masked input, or a
   * separate voice turn), then call this. When it passed, run the original request again: the same `check*` call with
   * the same conversation id, and do what the new verdict says. The second check is required: it can still stop the step.
   *
   * The answer is a secret. It goes only to the verify call: it is not returned, stored or logged here, and it must
   * never be added to the model's messages, your chat history or your logs.
   *
   *   const check = () => firewall.checkToolCall(conversationId, 'refund', { amount: 40 });
   *   let verdict = await check();
   *   if (decide(verdict, { canVerify: true }).hold?.kind === 'VERIFY') {
   *     const answer = await askMasked(verdict.challenge?.prompt); // your UI, not the model
   *     if ((await firewall.handleChallenge(verdict, answer)).passed) verdict = await check();
   *   }
   *   const d = decide(verdict);
   *   const toolResult = d.proceed ? await refund({ amount: 40 }) : d.toolResult;
   *
   * Throws a `TypeError` when there is no challenge ID to answer or `answer` isn't a string (nothing is sent, so no
   * failed attempt is counted), and the usual `AutessaError`s (a `NotFoundError` when the challenge expired: start a
   * new one).
   */
  async handleChallenge(challenge: ChallengeSource, answer: string, options: HandleChallengeOptions = {}): Promise<ChallengeResult> {
    const challengeId = challengeIdOf(challenge);
    if (!challengeId) {
      throw new TypeError('handleChallenge needs a challenge ID: pass the CHALLENGE verdict, its challenge, or the challenge ID.');
    }
    if (typeof answer !== 'string') {
      throw new TypeError("handleChallenge needs the answer as a string (pass '' for a phone approval).");
    }
    const req: FirewallChallengeVerifyRequest = { challengeId, answer };
    if (options.spoken) req.transcript = answer;
    if (options.method) req.method = options.method;
    const res = await this.challenge.verify(req, signalOf(options));
    const status = res.status ?? 'FAILED';
    return {
      passed: status === 'PASSED',
      status,
      locked: status === 'LOCKED',
      pending: status === 'PENDING',
      ...(typeof res.attemptsLeft === 'number' ? { attemptsLeft: res.attemptsLeft } : {}),
      challengeId,
    };
  }

  private check(sessionId: string, phase: Phase, fields: Partial<InspectRequest>, options: CheckOptions): Promise<InspectResponse> {
    const { signal, ...rest } = options;
    return this.inspect({ ...rest, ...fields, sessionId, phase } as InspectRequest, signal ? { signal } : {});
  }

  /**
   * Pinned tool definitions (read-only): one per (server, tool name), with `CHANGED` when a
   * different definition is waiting for an admin to approve it.
   */
  async listToolPins(options: { status?: 'PINNED' | 'CHANGED' | string; limit?: number } = {}): Promise<FirewallToolPinList> {
    const res = await this.client.get<FirewallToolPinList>('/clients/aaf/tool-pins', {
      status: options.status,
      limit: options.limit,
    });
    return { ...res, pins: res.pins ?? [] };
  }

  /** Scores audio for a synthetic (cloned) voice. */
  async voiceScore(input: VoiceInput, options: InspectOptions = {}): Promise<FirewallVoiceScoreResponse> {
    if ('audio' in input) {
      const form = new FormData();
      const blob = input.audio instanceof Blob ? input.audio : new Blob([input.audio as BlobPart]);
      form.append('file', blob, input.filename ?? (input.audioFormat === 'wav' ? 'audio.wav' : 'audio.pcm'));
      return this.client.request<FirewallVoiceScoreResponse>({
        method: 'POST',
        path: '/clients/aaf/voice/score',
        rawBody: form,
        ...signalOf(options),
      });
    }
    return this.client.post<FirewallVoiceScoreResponse>('/clients/aaf/voice/score', input, signalOf(options));
  }

  /** Recent alerts and flags, newest first. `since` defaults to 24 hours ago on the server. */
  async events(options: { since?: string | Date; limit?: number } = {}): Promise<FirewallEvent[]> {
    const res = await this.client.get<FirewallEventsResponse>('/clients/aaf/events', {
      since: options.since instanceof Date ? options.since.toISOString() : options.since,
      limit: options.limit,
    });
    return res.events ?? [];
  }

  /** How much sensitive data a subject has been shown today, against the policy limits. */
  disclosures(subjectId: string, policyName?: string): Promise<FirewallDisclosuresResponse> {
    return this.client.get<FirewallDisclosuresResponse>(`/clients/aaf/disclosures/${encodeURIComponent(subjectId)}`, {
      policyName,
    });
  }

  /** Totals and trends for the firewall dashboard. */
  dashboard(
    options: { from?: string; to?: string; source?: string; policyName?: string; apiKeyId?: string } = {},
  ): Promise<FirewallDashboardResponse> {
    return this.client.get<FirewallDashboardResponse>('/clients/aaf/dashboard', { ...options });
  }

  /** Today's word of the day (and duress word) for caller verification. */
  wordOfDay(agentId?: string): Promise<FirewallWordOfDayResponse> {
    return this.client.get<FirewallWordOfDayResponse>('/clients/aaf/word-of-day', { agentId });
  }
}

/** `work`, or the signal's reason if that comes first. The work goes on: other checks may be waiting for the same session. */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function signalOf(o: InspectOptions): { signal?: AbortSignal } {
  return o.signal ? { signal: o.signal } : {};
}

/** Warnings already logged in this process. The server's warnings are a few fixed sentences; the cap is a backstop. */
const loggedWarnings = new Set<string>();
const MAX_LOGGED_WARNINGS = 100;

/** Logs each distinct `warnings` entry once per process. Never fails the call. */
function logWarningsOnce(verdict: Pick<InspectResponse, 'warnings'> | null | undefined): void {
  const warnings = verdict?.warnings;
  if (!Array.isArray(warnings)) return;
  for (const w of warnings) {
    if (typeof w !== 'string' || !w || loggedWarnings.has(w) || loggedWarnings.size >= MAX_LOGGED_WARNINGS) continue;
    loggedWarnings.add(w);
    try {
      console.warn(`[autessa/firewall] inspect warning: ${w}`);
    } catch {
      // A broken console must not break a check.
    }
  }
}

function challengeIdOf(source: ChallengeSource | null | undefined): string | undefined {
  if (typeof source === 'string') return source.trim() || undefined;
  if (!source || typeof source !== 'object') return undefined;
  const nested = 'challenge' in source ? source.challenge : undefined;
  const id = nested && typeof nested === 'object' ? nested.challengeId : (source as Pick<FirewallChallenge, 'challengeId'>).challengeId;
  return typeof id === 'string' && id.trim() ? id : undefined;
}

/** Throws unless `verdict` can be read as one, so an answer from something in between never counts as allowed. */
function requireVerdict(verdict: unknown): asserts verdict is InspectResponse {
  const v = verdict as { action?: unknown; errors?: unknown } | null | undefined;
  const why =
    !v || typeof v !== 'object' || Array.isArray(v)
      ? 'was not a JSON object'
      : Array.isArray(v.errors) && v.errors.length > 0
        ? 'carried errors'
        : typeof v.action !== 'string' || !v.action
          ? 'had no action'
          : undefined;
  if (!why) return;
  throw new AutessaError({
    status: 200,
    code: 'BAD_RESPONSE',
    message: `The firewall's response ${why}, so it can't be trusted. Check AUTESSA_BASE_URL and any proxy in between.`,
  });
}

/** The text to show instead of a blocked one: the policy's `safeReply`, else `fallback`. */
export function safeReplyOf(verdict: Pick<InspectResponse, 'safeReply'> | undefined, fallback: string): string {
  const reply = verdict?.safeReply;
  return typeof reply === 'string' && reply.trim() ? reply : fallback;
}

/** Base64-encodes raw audio for `inspect({ phase: 'VOICE', audioB64 })`. */
export function audioToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

/**
 * Names of the tools a TOOL_DEFINITIONS verdict says to withhold. Empty in monitor mode. Follows the server's
 * instructions and its `withheldTools` list (entries are `server/name` or `name`). Without either, it uses the findings
 * that name a tool. When the definitions are stopped and nothing names a tool, every tool is withheld.
 */
export function withheldToolNames(verdict: InspectResponse, tools: ReadonlyArray<{ name: string; server?: string }> = []): Set<string> {
  const named = new Set<string>();
  const d = decide(verdict, { phase: 'TOOL_DEFINITIONS' });
  for (const entry of d.withheldTools) {
    const matches = tools.filter((t) => entry === t.name || entry === `${t.server ?? ''}/${t.name}`);
    if (matches.length === 0) named.add(entry.includes('/') ? entry.slice(entry.lastIndexOf('/') + 1) : entry);
    for (const t of matches) named.add(t.name);
  }
  if (d.proceed || named.size > 0) return named;
  for (const f of verdict.findings ?? []) {
    const name = f.toolName ?? (typeof f.detail === 'string' ? tools.find((t) => t.name === f.detail)?.name : undefined);
    if (name && f.action !== 'ALLOW' && f.action !== 'FLAG') named.add(name);
  }
  if (named.size === 0) for (const t of tools) named.add(t.name);
  return named;
}
