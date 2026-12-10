import {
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
export type InspectResponse = Omit<FirewallInspectResponse, 'findings' | 'reasons' | 'eventId'> & {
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
export type FirewallAction = NonNullable<FirewallInspectResponse['action']>;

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
   * The answer was accepted, so show the person a normal pass. It is also true for a duress answer (see `duress`):
   * run the original request again only when `proceed` is true, never on `passed` alone.
   */
  passed: boolean;
  /**
   * Go ahead: the answer passed and it wasn't the duress word (`passed && !duress`). The session is now verified:
   * run the original request again (the same `check*` call, with the same `sessionId`) and it is checked as a
   * verified person.
   */
  proceed: boolean;
  /** The server's status: `PASSED`, `FAILED`, `LOCKED` or `PENDING`. */
  status: NonNullable<FirewallChallengeVerifyResponse['status']>;
  /** Too many wrong answers: verification is paused for this session. Don't ask again; stop the turn. */
  locked: boolean;
  /** `PUSH_APPROVE`: still waiting for the person to approve on their phone. Ask again later. */
  pending: boolean;
  /** Wrong answers left before the session is locked, when the server counts them. */
  attemptsLeft?: number;
  /**
   * The person gave their duress word. For you only: never tell them. `status` is `PASSED` and `passed` is true, so
   * show them a normal pass. But don't run the step the challenge guarded and don't rerun the check (the session now
   * counts as verified, so a rerun can be allowed): at a tool call, give the model "That isn't available right now."
   * as the tool's result; on a user message, answer with that text. Keep refusing it for the rest of the session.
   * This is what an Autessa agent does after a duress answer.
   */
  duress: boolean;
  /** The challenge that was answered. */
  challengeId: string;
}

/** Audio to score: base64, raw bytes, or a URL the service can fetch. */
export type VoiceInput =
  | { audioB64: string; audioFormat?: 'pcm16_16k' | 'wav' }
  | { audio: Uint8Array | Blob; audioFormat?: 'pcm16_16k' | 'wav'; filename?: string }
  | { fileUrl: string };

/**
 * The AI Application Firewall. Check every point of a turn (user input, tool call,
 * tool result, final reply, caller voice) and act on the answer.
 *
 *   const firewall = new Firewall();
 *   const verdict = await firewall.checkInput('conv-1', text);
 *   if (stops(verdict)) ...
 */
export class Firewall {
  readonly client: AutessaClient;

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

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'firewall');
    const c = this.client;
    this.challenge = {
      start: (req, options = {}) =>
        c.post<FirewallChallengeStartResponse>('/clients/aaf/challenge/start', req, signalOf(options)),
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

  /** Checks one point of a turn and returns what to do (`ALLOW`, `FLAG`, `CHALLENGE`, `REQUIRE_APPROVAL`, `BLOCK`, `DURESS`). */
  async inspect(req: InspectRequest, options: InspectOptions = {}): Promise<InspectResponse> {
    const verdict = await this.client.post<InspectResponse>('/clients/aaf/inspect', req, signalOf(options));
    // Remember which phase was checked, so stops(verdict) can tell a tool call or result apart. The verdict's
    // own (enumerable) fields are unchanged.
    rememberPhase(verdict, req.phase);
    logWarningsOnce(verdict);
    return verdict;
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
   * separate voice turn), then call this. When `proceed` is true, run the original request again: the same `check*`
   * call with the same `sessionId` (the user's message, or the tool call). The session stays verified for the
   * policy's verified time, so the rerun is checked as a verified person. On `duress` (`passed` is true too), don't
   * rerun: refuse the guarded step.
   *
   * The answer is a secret. It goes only to the verify call: it is not returned, stored or logged here, and it must
   * never be added to the model's messages, your chat history or your logs.
   *
   *   const verdict = await firewall.checkToolCall('conv-1', 'refund', { amount: 40 });
   *   if (verdict.action === 'CHALLENGE') {
   *     const answer = await askMasked(verdict.challenge?.prompt);   // your UI, not the model
   *     const r = await firewall.handleChallenge(verdict, answer);
   *     if (r.duress) toolResult = "That isn't available right now."; // looks verified; the tool doesn't run
   *     else if (r.proceed) await firewall.checkToolCall('conv-1', 'refund', { amount: 40 }); // then run the tool
   *   }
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
    const duress = res.duress === true;
    return {
      passed: status === 'PASSED',
      proceed: status === 'PASSED' && !duress,
      status,
      locked: status === 'LOCKED',
      pending: status === 'PENDING',
      ...(typeof res.attemptsLeft === 'number' ? { attemptsLeft: res.attemptsLeft } : {}),
      duress,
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

/** The actions that mean "don't go ahead as is", at any phase. DURESS also stops, but only at a tool call or result. */
const STOPPING: ReadonlySet<string> = new Set(['BLOCK', 'CHALLENGE', 'REQUIRE_APPROVAL']);

/** The phases where an enforced DURESS stops: don't run the tool, or withhold its result. */
const DURESS_STOPS_AT: ReadonlySet<string> = new Set(['TOOL_CALL', 'TOOL_RESULT']);

/**
 * Where a verdict from `inspect()` keeps the phase it was checked at. `Symbol.for` gives the same key in every copy
 * of this module (the ESM and CJS builds, or a nested version), so `stops()` from one copy reads a verdict from
 * another. The property is non-enumerable: it isn't serialized, spread or compared.
 */
const PHASE_KEY = Symbol.for('autessa.firewall.phase');

function rememberPhase(verdict: unknown, phase: Phase): void {
  if (!verdict || typeof verdict !== 'object') return;
  try {
    Object.defineProperty(verdict, PHASE_KEY, { value: phase, enumerable: false, configurable: true, writable: true });
  } catch {
    // A frozen verdict keeps no phase; pass it to stops() instead.
  }
}

function phaseOf(verdict: object): string | undefined {
  const phase = (verdict as Record<symbol, unknown>)[PHASE_KEY];
  return typeof phase === 'string' ? phase : undefined;
}

/**
 * What to give the model when a tool call or tool result is stopped for `DURESS`: the same answer an Autessa agent
 * gives. It has no code and no reason, so nothing reveals the duress.
 */
export const NOT_AVAILABLE = "That isn't available right now.";

/**
 * True when the turn must not go ahead as is: an enforced BLOCK, CHALLENGE or REQUIRE_APPROVAL, or an enforced
 * DURESS at a tool call or tool result. For DURESS, don't run the tool (TOOL_CALL) or withhold what it returned
 * (TOOL_RESULT), and give the model {@link NOT_AVAILABLE}. DURESS at any other phase doesn't stop: carry on
 * normally. Always false in monitor mode (`enforced: false`), where the action is only what the policy would do.
 * A verdict without `enforced` counts as enforced.
 *
 * The phase is known for a verdict returned by this SDK's `check*` or `inspect` calls. For a verdict you got
 * another way (a copy, a cache), pass `phase`. A `phase` that isn't a string is ignored, so `verdicts.some(stops)`
 * works.
 */
export function stops(verdict: Pick<InspectResponse, 'action' | 'enforced'> | null | undefined, phase?: Phase): boolean {
  if (!verdict || verdict.enforced === false) return false;
  const action = verdict.action ?? 'ALLOW';
  if (STOPPING.has(action)) return true;
  if (action !== 'DURESS') return false;
  const checkedAt = typeof phase === 'string' ? phase : phaseOf(verdict);
  return checkedAt !== undefined && DURESS_STOPS_AT.has(checkedAt);
}

/**
 * True for an enforced DURESS: the person used their duress word. Never show it to them. At a tool call or tool
 * result `stops()` is also true: don't run the tool or withhold its result, and give the model {@link NOT_AVAILABLE}.
 */
export function isDuress(verdict: Pick<InspectResponse, 'action' | 'enforced'> | null | undefined): boolean {
  return !!verdict && verdict.enforced !== false && verdict.action === 'DURESS';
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
 * Names of the tools a TOOL_DEFINITIONS verdict says to withhold. Empty in monitor mode
 * (`enforced: false`). Uses `withheldTools` when the server sends it (entries are
 * `server/name` or `name`; the server's list is authoritative), else the findings that name a tool with a BLOCK outcome. When the
 * whole verdict is blocking and nothing names a tool, every tool is withheld.
 */
export function withheldToolNames(verdict: InspectResponse, tools: ReadonlyArray<{ name: string; server?: string }> = []): Set<string> {
  const named = new Set<string>();
  if (verdict.enforced === false) return named;
  if (Array.isArray(verdict.withheldTools)) {
    for (const entry of verdict.withheldTools) {
      const match = tools.find((t) => entry === t.name || entry === `${t.server ?? ''}/${t.name}`);
      named.add(match ? match.name : entry.includes('/') ? entry.slice(entry.lastIndexOf('/') + 1) : entry);
    }
    return named;
  }
  for (const f of verdict.findings ?? []) {
    const name = f.toolName ?? (typeof f.detail === 'string' ? tools.find((t) => t.name === f.detail)?.name : undefined);
    if (name && (f.action === undefined || STOPPING.has(f.action))) named.add(name);
  }
  if (named.size === 0 && STOPPING.has(verdict.action ?? 'ALLOW')) for (const t of tools) named.add(t.name);
  return named;
}

