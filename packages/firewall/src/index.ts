import {
  type AudioUploadLinkResponse,
  AutessaError,
  TimeoutError,
  ValidationError,
  env,
  invokeAgentToolRaw,
  type AgentToolInvokeResponse,
  type AutessaClient,
  type ClientLike,
  resolveClient,
  bytesToBase64,
  FIREWALL_ACTION_TEXTS,
  type FirewallCantVerify,
  type FirewallChallenge,
  type FirewallChallengeStartRequest,
  type FirewallChallengeStartResponse,
  type FirewallChallengeVerifyRequest,
  type FirewallChallengeVerifyResponse,
  type FirewallConfigDeleteResponse,
  type FirewallConfigListResponse,
  type FirewallConfigResponse,
  type FirewallConfigWhichRequest,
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
  type FirewallTimings,
  type FirewallToolDefinition,
  type ManifestV2_agentFirewall,
} from '@autessa/core';
import { decide, failModeApplies, isMap, rememberPhase, RESULT_NOT_KEPT, UNCHECKED_CALL, UNCHECKED_RESULT, type FirewallDecision } from './decision';
import { FirewallSessions, isSignedSessionId, type FirewallSessionOptions } from './sessions';
import { HeldSteps, type HeldStep } from './held';
import { WaitingResults, canonicalJson, type WaitingCall } from './waiting';
import {
  Turns,
  askUntilSettled,
  isExpired,
  stillHeld,
  type AskToVerify,
  type ChallengeResult,
  type FirewallMethod,
  type VerificationOutcome,
} from './verification';

export {
  decide,
  stops,
  failModeApplies,
  DEFAULT_SAFE_REPLY,
  RESULT_NOT_KEPT,
  STEP_STILL_HELD,
  UNCHECKED_CALL,
  UNCHECKED_RESULT,
  type DecidableVerdict,
  type DecideOptions,
  type FirewallDecision,
  type FirewallHold,
} from './decision';
export {
  isNeverMind,
  type AskToVerify,
  type ChallengeResult,
  type FirewallMethod,
  type VerificationOutcome,
  type VerifyAnswer,
  type VerifyQuestion,
} from './verification';
export { WaitingResults, type WaitingCall } from './waiting';
export { FirewallSessions, isSignedSessionId, type FirewallSessionOptions } from './sessions';
export { checkConversationId } from './conversation';

export type {
  FirewallToolDefinition,
  FirewallTimings,
  FirewallFinding,
  FirewallChallenge,
  FirewallCantVerify,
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
export type Phase = 'USER_INPUT' | 'TOOL_CALL' | 'TOOL_RESULT' | 'FINAL_RESPONSE' | 'VOICE' | 'TOOL_DEFINITIONS';

/** A request to `inspect()`. `sessionId` is your conversation id; `firewallId` comes from the `Firewall` unless you set it. */
export type InspectRequest = Omit<FirewallInspectRequest, 'phase' | 'sessionId' | 'firewallId' | 'tools' | 'result'> & {
  sessionId: string;
  firewallId?: string;
  phase: Phase;
  /** Tool definitions to check (phase `TOOL_DEFINITIONS`, at most 200). */
  tools?: FirewallToolDefinition[];
  /** What the tool returned: any JSON value. */
  result?: unknown;
};

/** The verdict from `inspect()`. Pass it to `decide()`. */
export type InspectResponse = Omit<FirewallInspectResponse, 'action'> & {
  /**
   * In the words of the agent's firewall config: `ALLOW`, `MONITOR`, `REDACT`, `VERIFY_FIRST` or `BLOCK`. A newer server
   * can send one this SDK doesn't know, which counts as a BLOCK.
   */
  action?: FirewallAction;
};

/** What happens with the step. */
export type FirewallAction = 'ALLOW' | 'MONITOR' | 'REDACT' | 'VERIFY_FIRST' | 'WAIT_FOR_APPROVAL' | 'BLOCK' | (string & {});

export interface InspectOptions {
  signal?: AbortSignal;
}

/**
 * Options for the `check*` calls: any other `inspect` field, plus `signal`. The ones to send whenever you have them:
 *
 * - `subjectId`: your own id for the signed-in person. Take it from your server's sign-in, never from the browser or the
 *   model. The same one for the whole conversation. Without it nobody can verify, and limits for each person can't count.
 * - `callId`: on a phone call to an Autessa number, the one your agent got when the call started.
 * - `toolServer`: the tool's server, by the same name in the tool list, its calls and its results.
 * - `voice: true` when the person speaks their answers, and `origin` with their `ip` and `country`.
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
  method?: FirewallMethod;
  signal?: AbortSignal;
}

/** Options for a step that may wait for the person to verify. */
export interface VerificationOptions {
  /** Asks the person. Without it a step that waits for them is stopped, and the model reads that they have to verify first. */
  ask?: AskToVerify;
  /** You run the tool with the decision's `args` when it has them. */
  canChangeArgs?: boolean;
  /** Your conversation id and the person. Two steps of one conversation then never ask at the same time. */
  conversationId?: string;
  subjectId?: string;
  /** For the question: the tool that waits. */
  toolName?: string;
  /** The person speaks their answers. */
  voice?: boolean;
  signal?: AbortSignal;
}

/** A step after asking the person, if it had to. The decision is made from the server's last answer. */
export interface VerifiedCheck {
  verdict: InspectResponse;
  decision: FirewallDecision;
  /** How asking ended. Absent when nobody was asked. */
  verification?: VerificationOutcome;
  /** `LOCKED_OUT`: when the person can try again (an ISO time), when the server said so. */
  until?: string;
}

/** One tool call for `runTool`. */
export interface ToolToRun {
  name: string;
  args?: Record<string, unknown>;
  /** Runs the tool. It gets the arguments to use, which can differ from the ones above. Never use your own copy. */
  run: (args: Record<string, unknown>) => unknown;
}

/** Options for `runTool`: the check options, how to ask the person, and what happens when Autessa can't be reached. */
export type RunToolOptions = Omit<CheckOptions, 'toolName' | 'args' | 'result' | 'text' | 'tools'> & {
  /** Asks the person to verify. Without it the model is told to, and the call can be made again after they have. */
  ask?: AskToVerify;
  /**
   * True: go on without a check when Autessa can't be reached or doesn't answer in time. It never applies to a call or a
   * result that was already held, to a refusal, nor once `signal` is aborted. Default false: the tool doesn't run.
   */
  failOpen?: boolean;
  /** Sees every verdict, for your logs. */
  onVerdict?: (verdict: InspectResponse, phase: Phase) => void;
  /**
   * The call was already checked, for a framework where that has to be before the call joins the history: what
   * `checkWithVerification` returned for this same call, with the same arguments and `canChangeArgs`. The call isn't
   * checked again, and everything after that is as usual. When its decision doesn't proceed, the tool doesn't run.
   */
  checked?: VerifiedCheck;
};

/** Options for `toolsToOffer`: the check options, and who sees the verdicts. */
export type ToolsToOfferOptions = CheckOptions & {
  /** Sees the verdict of each list that is really sent, for your logs. A list of over 200 tools is sent in parts. */
  onVerdict?: (verdict: InspectResponse, phase: Phase) => void;
};

/** What came of one tool call. */
export interface ToolRun {
  /** True: give the model `result`. False: give it `text`. */
  ok: boolean;
  /** What the tool returned. Set only when `ok`. */
  result?: unknown;
  /** What the model reads instead. Set only when not `ok`. */
  text?: string;
  /** The arguments that count for this call. Keep them in the conversation's history instead of the ones the model sent. */
  args: Record<string, unknown>;
  /**
   * Whether the tool ran just now. False too when a result that waited was handed out. With an `error` from
   * `runAutessaTool`, true means that it may have.
   */
  ran: boolean;
  /** The tool ran and its result waits here. The same call, made again, asks for it without running the tool again. */
  waits: boolean;
  /** How asking the person ended, when they were asked. */
  verification?: VerificationOutcome;
  /** The person has to verify and can't: why, and until when. */
  cantVerify?: FirewallCantVerify;
  /** The check failed. With `failOpen` the tool may have run all the same. */
  error?: Error;
}

/** Audio to score: base64, raw bytes, or the `s3Uri` of an upload to `voice/generate-audio-upload-link`. */
export type VoiceInput =
  | { audioB64: string; audioFormat?: 'pcm16_16k' | 'wav' }
  | { audio: Uint8Array | Blob; audioFormat?: 'pcm16_16k' | 'wav'; filename?: string }
  | { s3Uri: string; audioFormat?: 'pcm16_16k' | 'wav' };

export interface FirewallOptions {
  /**
   * Which external agent this is: its firewall config in Autessa decides. Autessa makes the ID when the agent is created.
   * Default: env `AUTESSA_FIREWALL_ID`. Every check needs one, here or in its options.
   */
  firewallId?: string;
  /**
   * The longest one check may take, retries included. Default: the client's own `timeoutMs` (30 seconds). A check can take
   * about 20 seconds when an AI review is part of it, so with less than 25 you can miss an answer.
   */
  timeoutMs?: number;
  /** How conversation ids become signed session ids. */
  sessions?: FirewallSessionOptions;
}

type Change<T> = T extends readonly unknown[] ? T : T extends object ? { [K in keyof T]?: Change<T[K]> | null } : T;

/**
 * Settings of an agent's firewall config, named as in the `firewall` of an agent in a CDK project. `null` puts a setting back to its
 * default, and a list is replaced as a whole.
 */
export type FirewallConfigSettings = Change<ManifestV2_agentFirewall>;

/**
 * The AI Application Firewall. Check every point of a turn (user input, tool call,
 * tool result, final reply, caller voice) and do what the answer says.
 *
 *   const firewall = new Firewall({}, { firewallId: 'fw_...' }); // or env AUTESSA_FIREWALL_ID
 *   const verdict = await firewall.checkInput('support-chat-42', text, { subjectId: user.id });
 *   const d = decide(verdict);
 *   if (!d.proceed) return d.reply;
 *
 * Give every check your own conversation id, from your server's records, and the same `subjectId`. The SDK turns it
 * into a signed session id, so nobody can pick or fake another conversation's. A placeholder such as `demo` and an id
 * under 8 bytes are refused.
 *
 * Send every step you can: messages, the tool list, tool calls, their results and replies. A setting that needs a step
 * your app never sends can't work.
 */
export class Firewall {
  readonly client: AutessaClient;

  /** Which external agent the checks are for. */
  readonly firewallId: string | undefined;

  /** Results of tools that ran and wait for the person to verify. `runTool` uses it for you. */
  readonly waiting = new WaitingResults();

  /** The signed session ids. Every check uses it for you. */
  readonly sessions: FirewallSessions;

  /** Verifying a person: start a challenge, then check their answer. */
  readonly challenge: {
    start(req: Omit<FirewallChallengeStartRequest, 'firewallId'> & { firewallId?: string }, options?: InspectOptions): Promise<FirewallChallengeStartResponse>;
    verify(req: FirewallChallengeVerifyRequest, options?: InspectOptions): Promise<FirewallChallengeVerifyResponse>;
  };

  /** Authenticator-app (TOTP) enrollment for callers. */
  readonly totp: {
    enroll(subjectId: string, label?: string): Promise<FirewallTotpEnrollResponse>;
    confirm(subjectId: string, code: string): Promise<FirewallTotpConfirmResponse>;
    status(subjectId: string): Promise<FirewallTotpStatusResponse>;
    /** Removes a set-up authenticator app. Needs a current code from it. */
    remove(subjectId: string, code?: string): Promise<FirewallTotpRemoveResponse>;
  };

  /** The firewall config of each agent. The key needs `AAF_CONFIG_MANAGE`, and an Autessa agent among its own. */
  readonly configs: {
    /** Adds an external agent. The answer has the `firewallId` its app sends with every check. */
    create(name: string, settings?: FirewallConfigSettings): Promise<FirewallConfigResponse>;
    /**
     * Changes only the settings you send. With a `firewallId`, another `name` renames the external agent. With the `version` you
     * read, it throws an `AutessaError` with status 409 when someone else changed the same settings since.
     */
    save(agent: FirewallConfigWhichRequest, settings: FirewallConfigSettings, options?: { version?: number }): Promise<FirewallConfigResponse>;
    get(agent: FirewallConfigWhichRequest): Promise<FirewallConfigResponse>;
    list(): Promise<FirewallConfigListResponse>;
    /** An external agent's `firewallId` stops working. */
    delete(agent: FirewallConfigWhichRequest): Promise<FirewallConfigDeleteResponse>;
  };

  private readonly timeoutMs: number;
  private readonly asking = new Turns();
  private readonly held = new HeldSteps();
  /** The tool lists that were checked, by conversation, the least recently used first. */
  private readonly lists = new Map<string, { of: string; config: number | undefined; withheld: Promise<string[] | null> }>();
  /** The version of each agent's config, as the last answer had it. */
  private readonly configVersions = new Map<string, number>();

  constructor(client?: ClientLike, options: FirewallOptions = {}) {
    this.client = resolveClient(client, 'firewall');
    this.timeoutMs = options.timeoutMs ?? this.client.timeoutMs;
    this.sessions = new FirewallSessions(this.client, options.sessions, this.timeoutMs);
    this.firewallId = options.firewallId ?? env('AUTESSA_FIREWALL_ID');
    const c = this.client;
    this.challenge = {
      start: (req, options = {}) =>
        this.inSession(this.named(req), (r, leftMs) => c.post<FirewallChallengeStartResponse>('/clients/aaf/challenge/start', r, within(leftMs, options)), options.signal),
      // Never sent twice: a wrong answer would count twice.
      verify: (req, options = {}) =>
        c.post<FirewallChallengeVerifyResponse>('/clients/aaf/challenge/verify', req, { ...within(this.timeoutMs, options), maxAttempts: 1 }),
    };
    this.totp = {
      enroll: (subjectId, label) =>
        c.post<FirewallTotpEnrollResponse>('/clients/aaf/totp/enroll', { subjectId, ...(label ? { label } : {}) }),
      confirm: (subjectId, code) => c.post<FirewallTotpConfirmResponse>('/clients/aaf/totp/confirm', { subjectId, code }),
      status: (subjectId) => c.post<FirewallTotpStatusResponse>('/clients/aaf/totp/status', { subjectId }),
      remove: (subjectId, code) =>
        c.post<FirewallTotpRemoveResponse>('/clients/aaf/totp/remove', { subjectId, ...(code ? { code } : {}) }),
    };
    // Sent once where a second time would fail because the first one worked.
    const once = { maxAttempts: 1 };
    this.configs = {
      create: (name, settings = {}) => c.post<FirewallConfigResponse>('/clients/aaf/configs/create', { config: { ...settings, name } }, once),
      save: (agent, settings, { version } = {}) =>
        c.post<FirewallConfigResponse>('/clients/aaf/configs/save', { config: { ...settings, ...agent }, version }, version === undefined ? {} : once),
      get: (agent) => c.post<FirewallConfigResponse>('/clients/aaf/configs/get', agent),
      list: () => c.post<FirewallConfigListResponse>('/clients/aaf/configs/list', {}),
      delete: (agent) => c.post<FirewallConfigDeleteResponse>('/clients/aaf/configs/delete', agent, once),
    };
  }

  /**
   * Checks one point of a turn. Pass the verdict to `decide()` for what to do, or to `stops()` for a yes or no.
   * `sessionId` is your conversation id, or an id that is already signed.
   *
   * An answer that isn't a verdict (empty, with no action, or carrying errors) throws an `AutessaError` with code
   * `BAD_RESPONSE`. Treat that step as blocked: `failModeApplies()` is false for it. So it is for `STEP_STILL_HELD`: Autessa
   * can't be reached now, and the same call or result was held before, until the person verifies.
   */
  async inspect(req: InspectRequest, options: InspectOptions = {}): Promise<InspectResponse> {
    const named = this.named(req);
    const step = heldStepOf(named);
    let verdict: InspectResponse;
    try {
      verdict = await this.inSession(
        named,
        (r, leftMs) => this.client.post<InspectResponse>('/clients/aaf/inspect', r, within(leftMs, options)),
        options.signal,
      );
      requireVerdict(verdict);
    } catch (err) {
      // Whoever gave up gets their own reason back. Running out of time says nothing new about the step.
      const gaveUp = options.signal?.aborted === true && (err as Error | undefined)?.name !== 'TimeoutError';
      throw step && !gaveUp && failModeApplies(err) && this.held.has(step) ? stillHeld(err) : err;
    }
    if (step) {
      const { proceed, hold } = decide(verdict, { phase: req.phase, canVerify: true, canChangeArgs: true });
      if (proceed) this.held.release(step);
      else if (hold || HOLDS.has(verdict.action ?? '')) this.held.hold(step);
    }
    if (typeof verdict.configVersion === 'number') this.configVersions.set(named.firewallId, verdict.configVersion);
    // Remember which phase was checked, so stops(verdict) and decide(verdict) know it. The verdict's own (enumerable)
    // fields are unchanged.
    rememberPhase(verdict, req.phase);
    logWarningsOnce(verdict);
    return verdict;
  }

  /** `req` with the agent it is for. Without one nothing is sent. */
  private named<R extends { firewallId?: string }>(req: R): R & { firewallId: string } {
    const firewallId = (req.firewallId ?? this.firewallId)?.trim();
    if (!firewallId) {
      throw new ValidationError({
        status: 400,
        code: 'FIREWALL_ID_MISSING',
        message: "The firewall needs to know which external agent this is. Pass { firewallId } to Firewall, or set AUTESSA_FIREWALL_ID.",
        hint: "Autessa makes the ID when you create the external agent. It is on the agent's page and in its firewall config.",
      });
    }
    return { ...req, firewallId };
  }

  /**
   * Sends `req` with its conversation id turned into a signed session id. An expired id is replaced once. All of it takes
   * at most `timeoutMs`: `send` gets what is left of it.
   */
  private async inSession<R extends { sessionId?: string; subjectId?: string }, T>(
    req: R,
    send: (req: R, leftMs: number) => Promise<T>,
    signal?: AbortSignal,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const conversationId = req.sessionId as string;
    const ends = Date.now() + timeoutMs;
    const left = (): number => Math.max(0, ends - Date.now());
    const inTime = (id: Promise<string>): Promise<string> => unlessAborted(unlessLate(id, left(), timeoutMs), signal);
    const sessionId = await inTime(this.sessions.get(conversationId, req.subjectId));
    try {
      return await send({ ...req, sessionId }, left());
    } catch (err) {
      const expired = err instanceof AutessaError && err.code === 'SESSION_EXPIRED';
      if (!expired || isSignedSessionId(conversationId)) throw err;
      const renewed = await inTime(this.sessions.renew(conversationId, req.subjectId, sessionId));
      return send({ ...req, sessionId: renewed }, left());
    }
  }

  /** Checks what the user said (USER_INPUT). */
  checkInput(sessionId: string, text: string, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'USER_INPUT', { text }, options);
  }

  /**
   * Checks your agent's reply before the user sees it (FINAL_RESPONSE). Send the whole reply, not pieces of it: a card
   * number split over two pieces isn't found. When something had to be taken out (REDACT), the decision's `reply` is the
   * rest, and what to send and keep instead.
   */
  checkOutput(sessionId: string, text: string, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'FINAL_RESPONSE', { text }, options);
  }

  /** Checks a tool call before it runs (TOOL_CALL). {@link runTool} does this and everything that follows from it. */
  checkToolCall(sessionId: string, toolName: string, args: Record<string, unknown> = {}, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_CALL', { toolName, args }, options);
  }

  /** Checks what a tool returned before the model sees it (TOOL_RESULT). Send the call's `args` in the options too. */
  checkToolResult(sessionId: string, toolName: string, result: unknown, options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_RESULT', { toolName, result } as Partial<InspectRequest>, options);
  }

  /**
   * Sends your agent's tools to be checked (TOOL_DEFINITIONS, at most 200 at a time). {@link toolsToOffer} does it for you
   * and gives back the tools the model may have.
   */
  checkToolDefinitions(sessionId: string, tools: FirewallToolDefinition[], options: CheckOptions = {}): Promise<InspectResponse> {
    return this.check(sessionId, 'TOOL_DEFINITIONS', { tools }, options);
  }

  /**
   * The tools the model may have: `tools` without the ones the agent's settings withhold. Call it each time before you give
   * the model its tools. The list is only sent when it is new for the conversation, when it changed, or when the agent's
   * settings did.
   *
   * It throws when the list can't be checked. Unless your own fail setting may decide (`failModeApplies`), offer no tools.
   */
  async toolsToOffer<T extends FirewallToolDefinition>(sessionId: string, tools: readonly T[], { onVerdict, ...options }: ToolsToOfferOptions = {}): Promise<T[]> {
    if (tools.length === 0) return [];
    const { firewallId } = this.named(options);
    const definitions = tools.map(({ name, description, inputSchema, server }) => ({
      name,
      ...(description === undefined ? {} : { description }),
      ...(inputSchema === undefined ? {} : { inputSchema }),
      ...(server ? { server } : {}),
    }));
    const key = JSON.stringify([firewallId, sessionId, options.subjectId ?? '']);
    const of = canonicalJson(definitions);
    const config = this.configVersions.get(firewallId);
    let list = this.lists.get(key);
    if (!list || list.of !== of || list.config !== config) {
      const checked: { of: string; config: number | undefined; withheld: Promise<string[] | null> } = { of, config, withheld: Promise.resolve(null) };
      checked.withheld = this.withheldOf(sessionId, definitions, options, onVerdict).then(({ withheld, config }) => {
        checked.config = config;
        return withheld;
      });
      list = checked;
      checked.withheld.catch(() => {
        if (this.lists.get(key) === checked) this.lists.delete(key);
      });
    }
    this.lists.delete(key);
    this.lists.set(key, list);
    if (this.lists.size > MAX_LISTS) this.lists.delete(this.lists.keys().next().value!);
    const withheld = await list.withheld;
    return withheld === null ? [] : tools.filter((t) => !withheld.includes(t.server ? `${t.server}/${t.name}` : t.name) && !withheld.includes(t.name));
  }

  /**
   * The withheld tools of a whole list, as `server/name`; null = offer none. `config` is the version of the settings that its
   * first part was checked with: when they change halfway, the list is sent again the next time.
   */
  private async withheldOf(
    sessionId: string,
    tools: FirewallToolDefinition[],
    options: CheckOptions,
    onVerdict: ToolsToOfferOptions['onVerdict'],
  ): Promise<{ withheld: string[] | null; config: number | undefined }> {
    const withheld: string[] = [];
    let none = false;
    let config: number | undefined;
    for (let i = 0; i < tools.length; i += MAX_TOOLS_PER_CHECK) {
      const verdict = await this.checkToolDefinitions(sessionId, tools.slice(i, i + MAX_TOOLS_PER_CHECK), options);
      onVerdict?.(verdict, 'TOOL_DEFINITIONS');
      if (i === 0) config = verdict.configVersion ?? this.configVersions.get(this.named(options).firewallId);
      const d = decide(verdict, { phase: 'TOOL_DEFINITIONS' });
      withheld.push(...d.withheldTools);
      none ||= !d.proceed;
    }
    return { withheld: none ? null : withheld, config };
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
   * You need it when the answer comes in another request than the question: keep `verdict.challenge.challengeId` with the
   * chat, call this with what the person typed, then let the agent make the same call again. Within one request,
   * {@link runTool} and {@link checkWithVerification} do all of it.
   *
   * After it passed, always check the step again and do what the new verdict says: it can still be stopped.
   *
   * The answer is a secret. It goes only to the verify call: it is not returned, stored or logged here, and it must
   * never be added to the model's messages, your chat history or your logs. For "never mind", don't call this: a wrong
   * answer counts (`isNeverMind` recognizes it).
   *
   * Throws a `TypeError` when there is no challenge ID to answer or `answer` isn't a string (nothing is sent, so no
   * wrong answer is counted), and the usual `AutessaError`s.
   */
  async handleChallenge(challenge: ChallengeSource, answer: string, options: HandleChallengeOptions = {}): Promise<ChallengeResult> {
    const challengeId = challengeIdOf(challenge);
    if (!challengeId) {
      throw new TypeError('handleChallenge needs a challenge ID: pass the verdict that asks to verify, its challenge, or the challenge ID.');
    }
    if (typeof answer !== 'string') throw new TypeError('handleChallenge needs the answer as a string.');
    const req: FirewallChallengeVerifyRequest = { challengeId, answer };
    if (options.spoken) req.transcript = answer;
    if (options.method) req.method = options.method;
    let res: FirewallChallengeVerifyResponse;
    try {
      res = await this.challenge.verify(req, signalOf(options));
    } catch (err) {
      if (!isExpired(err)) throw err;
      return { passed: false, status: 'EXPIRED', locked: false, expired: true, challengeId };
    }
    const status = res.status ?? 'UNKNOWN';
    return {
      passed: status === 'PASSED',
      status,
      locked: status === 'LOCKED',
      expired: false,
      ...(typeof res.attemptsLeft === 'number' ? { attemptsLeft: res.attemptsLeft } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      ...(res.until ? { until: res.until } : {}),
      challengeId,
    };
  }

  /**
   * Runs a check, and when it waits for the person to verify, asks them, checks their answer and runs the check again:
   * after a wrong answer until they are locked out, and once more when another method is needed. The server's last answer
   * decides.
   *
   *   const { decision } = await firewall.checkWithVerification(
   *     () => firewall.checkToolCall(id, 'refund', args, { subjectId }),
   *     { ask: (q) => askMasked(q.prompt), conversationId: id, subjectId, toolName: 'refund' },
   *   );
   *
   * Once a step was held, a failure throws an error with code `STEP_STILL_HELD`, and `failModeApplies` is false for it.
   */
  async checkWithVerification(check: () => Promise<InspectResponse>, options: VerificationOptions = {}): Promise<VerifiedCheck> {
    const can = { canChangeArgs: options.canChangeArgs === true };
    const holds = (v: InspectResponse): FirewallChallenge | undefined => {
      const { hold } = decide(v, { ...can, canVerify: true });
      return hold?.kind === 'VERIFY' ? { ...v.challenge, challengeId: hold.id } : undefined;
    };
    const { answer: verdict, ...rest } = await this.settle(check, holds, options);
    return { verdict, decision: decide(verdict, can), ...rest };
  }

  /** The first answer, or the last one after asking the person. */
  private async settle<T>(
    check: () => Promise<T>,
    holds: (answer: T) => FirewallChallenge | undefined,
    options: VerificationOptions,
  ): Promise<{ answer: T; verification?: VerificationOutcome; until?: string }> {
    const first = await check();
    const { ask } = options;
    if (!ask || !holds(first)) return { answer: first };
    const key = JSON.stringify([options.conversationId ?? this.waitingFor++, options.subjectId ?? '']);
    try {
      return await this.asking.take(key, async (waited) =>
        askUntilSettled(
          // The person may just have verified for the step before this one.
          waited ? await check() : first,
          check,
          holds,
          (id, answer, how) => this.handleChallenge(id, answer, how),
          { ask, toolName: options.toolName, voice: options.voice, signal: options.signal },
        ),
      );
    } catch (err) {
      throw stillHeld(err);
    }
  }

  private waitingFor = 0;

  /**
   * One tool call from start to end: checks it, asks the person to verify when the firewall wants that, runs the tool with
   * the arguments it may have, and checks what it returned.
   *
   *   const r = await firewall.runTool(conversationId, { name: 'refund', args, run: (a) => refund(a) }, { subjectId, ask });
   *   messages.push(toolResult(callId, r.ok ? r.result : r.text));
   *
   * - The tool gets its arguments from the firewall. When something was taken out of them, `args` has what it ran with.
   * - A result that goes over a limit waits in this process, for an hour at most. The person verifies, and it is handed out
   *   without running the tool again: at once when `ask` is set, else when the model makes the same call again. After a
   *   restart the same call runs the tool again.
   * - Nothing is thrown for a check that failed: the model gets a text, and `error` has the reason. What `run` throws is
   *   passed on. If the model reads that error's text, check it as a result first.
   */
  async runTool(conversationId: string, tool: ToolToRun, options: RunToolOptions = {}): Promise<ToolRun> {
    const { ask, failOpen = false, onVerdict, checked, ...fields } = options;
    const { name } = tool;
    const settling: VerificationOptions = {
      ...(ask ? { ask } : {}),
      conversationId,
      ...(options.subjectId ? { subjectId: options.subjectId } : {}),
      toolName: name,
      voice: options.voice === true,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const seen = async (phase: Phase, check: Promise<InspectResponse>): Promise<InspectResponse> => {
      const verdict = await check;
      onVerdict?.(verdict, phase);
      return verdict;
    };

    // Whoever gave up doesn't want the tool run, and that says nothing about whether Autessa can be reached.
    const mayFailOpen = (err: unknown): boolean => failOpen && options.signal?.aborted !== true && failModeApplies(err);

    let args = tool.args ?? {};
    let error: Error | undefined;
    let asked: Partial<VerifiedCheck> = {};
    try {
      const sent = args;
      if (checked) options.signal?.throwIfAborted();
      const call =
        checked ??
        (await this.checkWithVerification(() => seen('TOOL_CALL', this.checkToolCall(conversationId, name, sent, fields)), {
          ...settling,
          canChangeArgs: true,
        }));
      if (!call.decision.proceed) {
        const text = call.verification === 'DECLINED' ? DECLINED : (call.decision.toolResult ?? TOOL_BLOCKED);
        return { ok: false, text, args, ran: false, waits: false, ...whyOf(call) };
      }
      args = call.decision.args ?? args;
      asked = call;
    } catch (err) {
      error = errorOf(err);
      if (!mayFailOpen(err)) {
        logOnce(`the call of ${name} couldn't be checked, so it didn't run: ${error.message}`);
        return { ok: false, text: UNCHECKED_CALL, args, ran: false, waits: false, error };
      }
      logOnce(`Autessa couldn't be reached, and tools run without a check (failOpen): ${error.message}`);
    }

    // As they are now: the tool may change the object it gets.
    const ranWith = structuredClone(args);
    const waiting: WaitingCall = {
      conversationId,
      subjectId: options.subjectId,
      firewallId: options.firewallId ?? this.firewallId,
      toolServer: options.toolServer,
      toolName: name,
      args: ranWith,
    };
    const giveOut = async (result: unknown, ran: boolean): Promise<ToolRun> => {
      const about = { args: ranWith, ran, ...(asked.verification ? { verification: asked.verification } : {}) };
      const waits = (): boolean => !ran || this.waiting.keep(waiting, result);
      try {
        const out = await this.checkWithVerification(
          () => seen('TOOL_RESULT', this.checkToolResult(conversationId, name, result, { ...fields, args: ranWith })),
          settling,
        );
        if (out.decision.proceed) return { ok: true, result, waits: false, ...about, ...whyOf(out), ...(error ? { error } : {}) };
        const text = out.verification === 'DECLINED' ? DECLINED : (out.decision.toolResult ?? RESULT_REMOVED);
        // Somebody can still verify for it. Any other result that was stopped isn't kept.
        const later = out.verdict.action === 'VERIFY_FIRST' && !NOBODY_CAN.has(out.verdict.cantVerify?.code ?? '');
        if (!later && ran) return { ok: false, text, waits: false, ...about, ...whyOf(out) };
        const kept = waits();
        return { ok: false, text: kept ? text : RESULT_NOT_KEPT, waits: kept, ...about, ...whyOf(out) };
      } catch (err) {
        const failed = errorOf(err);
        if (ran && mayFailOpen(err)) {
          logOnce(`Autessa couldn't be reached, and results are used without a check (failOpen): ${failed.message}`);
          return { ok: true, result, waits: false, ...about, error: failed };
        }
        logOnce(`the result of ${name} couldn't be checked, so it was held back: ${failed.message}`);
        return { ok: false, text: UNCHECKED_RESULT, waits: waits(), ...about, error: failed };
      }
    };

    const before = await this.waiting.release(waiting, async (result) => {
      const value = await giveOut(result, false);
      return { released: value.ok, value };
    });
    return before ? before.value : giveOut(await tool.run(args), true);
  }

  /**
   * Runs one of Autessa's own tools (a company tool, a table or Drive search, a text or an email) for this external agent.
   * Its settings apply on Autessa's side: what they stop doesn't run, and a result that waits is kept there.
   *
   *   const r = await firewall.runAutessaTool(conversationId, 'send_email', { to, subject, body }, { subjectId, ask });
   *
   * Don't send the same call to `checkToolCall` as well. The tool isn't tried again after a timeout, because it may have run.
   */
  async runAutessaTool(
    conversationId: string,
    name: string,
    input: Record<string, unknown>,
    options: { subjectId?: string; firewallId?: string; ask?: AskToVerify; voice?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ToolRun & { isError?: boolean }> {
    const { firewallId } = this.named(options);
    const { subjectId, voice, signal } = options;
    // The last request has no answer yet, so nobody knows whether the tool ran.
    let sent = false;
    let last: AgentToolInvokeResponse | undefined;
    const invoke = (): Promise<AgentToolInvokeResponse> =>
      this.inSession(
        { sessionId: conversationId, ...(subjectId ? { subjectId } : {}) },
        async ({ sessionId }, leftMs) => {
          sent = true;
          const res = await invokeAgentToolRaw(this.client, name, input, {
            sessionId,
            firewallId,
            ...(subjectId ? { subjectId } : {}),
            ...(voice ? { voice } : {}),
            ...(signal ? { signal } : {}),
            timeoutMs: leftMs,
            maxAttempts: 1,
          }).catch((err: unknown) => {
            // A refusal comes before the tool runs.
            if (err instanceof AutessaError && err.status >= 400 && err.status < 500 && err.status !== 408) sent = false;
            throw err;
          });
          if (!isMap(res) || (res.output === undefined && res.isError === undefined && !res.stopped)) throw badResponse('had no output');
          sent = false;
          last = res;
          return res;
        },
        signal,
        options.timeoutMs ?? AUTESSA_TOOL_TIMEOUT_MS,
      );
    let asked: { verification?: VerificationOutcome };
    let res: AgentToolInvokeResponse;
    try {
      const { answer, ...rest } = await this.settle(
        invoke,
        ({ stopped }) => (stopped?.action === 'VERIFY_FIRST' ? (stopped.challenge ?? undefined) : undefined),
        {
          ...(options.ask ? { ask: options.ask } : {}),
          conversationId,
          ...(subjectId ? { subjectId } : {}),
          toolName: name,
          voice: voice === true,
          ...(signal ? { signal } : {}),
        },
      );
      res = answer;
      asked = rest;
    } catch (err) {
      const error = errorOf(err);
      logOnce(`${name} couldn't be run: ${error.message}`);
      // The person couldn't be asked, or their answer not checked: the last answer says how far the tool got.
      if (!sent && last?.stopped?.phase === 'TOOL_RESULT') {
        return { ok: false, text: UNCHECKED_RESULT, args: isMap(last.changed?.input) ? last.changed.input : input, ran: true, waits: true, error };
      }
      return { ok: false, text: sent ? MAY_HAVE_RUN : (whatIsWrong(err) ?? UNCHECKED_CALL), args: input, ran: sent, waits: false, error };
    }
    const args = isMap(res.changed?.input) ? res.changed.input : input;
    const about = { args, ...(asked.verification ? { verification: asked.verification } : {}) };
    const { stopped } = res;
    if (!stopped) return { ok: true, result: res.output, ran: true, waits: false, ...about, ...(res.isError ? { isError: true } : {}) };
    const said = isMap(res.output) && typeof res.output['error'] === 'string' ? res.output['error'] : '';
    const afterwards = stopped.phase === 'TOOL_RESULT';
    return {
      ok: false,
      text: said || (afterwards ? RESULT_REMOVED : TOOL_BLOCKED),
      ran: afterwards,
      waits: afterwards && stopped.action === 'VERIFY_FIRST' && !NOBODY_CAN.has(stopped.cantVerify?.code ?? ''),
      ...about,
      ...(stopped.cantVerify ? { cantVerify: stopped.cantVerify } : {}),
    };
  }

  private check(sessionId: string, phase: Phase, fields: Partial<InspectRequest>, options: CheckOptions): Promise<InspectResponse> {
    const { signal, ...rest } = options;
    return this.inspect({ ...rest, ...fields, sessionId, phase } as InspectRequest, signal ? { signal } : {});
  }

  /** A link to PUT a recording to (`requiredHeaders` say how). Then score it with `voiceScore({ s3Uri })`. */
  voiceUploadLink(): Promise<AudioUploadLinkResponse> {
    return this.client.post<AudioUploadLinkResponse>('/clients/aaf/voice/generate-audio-upload-link', {});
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

  /**
   * Recent alerts and flags, newest first. `since` defaults to 24 hours ago on the server. `firewallId`: only this external
   * agent's; left out, every agent's.
   */
  async events(options: { since?: string | Date; limit?: number; firewallId?: string } = {}): Promise<FirewallEvent[]> {
    const res = await this.client.post<FirewallEventsResponse>('/clients/aaf/events', {
      since: options.since instanceof Date ? options.since.toISOString() : options.since,
      limit: options.limit,
      firewallId: options.firewallId,
    });
    return res.events ?? [];
  }

  /** The agent's limits on sensitive records, and how many count towards each now for this person. */
  disclosures(subjectId: string, firewallId?: string): Promise<FirewallDisclosuresResponse> {
    return this.client.post<FirewallDisclosuresResponse>(
      '/clients/aaf/disclosures',
      this.named({ subjectId, ...(firewallId ? { firewallId } : {}) }),
    );
  }

  /** Totals and trends for the firewall dashboard, for every agent unless you name one with `firewallId`. */
  dashboard(
    options: { from?: string; to?: string; source?: string; firewallId?: string; apiKeyId?: string } = {},
  ): Promise<FirewallDashboardResponse> {
    return this.client.post<FirewallDashboardResponse>('/clients/aaf/dashboard', { ...options });
  }

  /** Today's word of the day, for your staff. */
  wordOfDay(agentId?: string): Promise<FirewallWordOfDayResponse> {
    return this.client.post<FirewallWordOfDayResponse>('/clients/aaf/word-of-day', agentId ? { agentId } : {});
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

/** `work`, or a timeout when it takes longer than `leftMs`. The work goes on: other checks may be waiting for it too. */
function unlessLate<T>(work: Promise<T>, leftMs: number, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const late = (): void => reject(new TimeoutError({ status: 0, code: 'timeout', message: `The check took longer than ${timeoutMs} ms.` }));
    const timer = setTimeout(late, leftMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** The server takes at most this many tools at a time. */
const MAX_TOOLS_PER_CHECK = 200;
/** Conversations whose tool list is remembered. One that is forgotten is only sent again. */
const MAX_LISTS = 1000;
/** Autessa's tools can take longer than a check. */
const AUTESSA_TOOL_TIMEOUT_MS = 120_000;
const TOOL_BLOCKED = FIREWALL_ACTION_TEXTS['toolBlocked']!;
const RESULT_REMOVED = FIREWALL_ACTION_TEXTS['resultRemoved']!;
const DECLINED =
  "Not done: this needs the person to verify who they are, and they chose not to. Don't make the same call again unless they ask for it.";
const MAY_HAVE_RUN =
  "No answer came back, so it isn't known whether this was done. Don't do it again or try another way. Tell the person.";
/** The reasons a person can't verify that don't pass by themselves. */
const NOBODY_CAN: ReadonlySet<string> = new Set(['NO_SUBJECT', 'NO_METHOD']);

/** What the firewall answers when a step waits for somebody, also when there is nobody to wait for. */
const HOLDS: ReadonlySet<string> = new Set(['VERIFY_FIRST', 'WAIT_FOR_APPROVAL']);

/** The tool call that a check is about; undefined for any other check. */
function heldStepOf(req: InspectRequest & { firewallId: string }): HeldStep | undefined {
  if ((req.phase !== 'TOOL_CALL' && req.phase !== 'TOOL_RESULT') || !req.toolName) return undefined;
  const { phase, sessionId: conversationId, subjectId, firewallId, toolServer, toolName, args } = req;
  return { phase, conversationId, subjectId, firewallId, toolServer, toolName, args };
}

/** What the model reads when one of Autessa's tools refused its arguments, so that it can correct them. */
function whatIsWrong(err: unknown): string | undefined {
  if (!(err instanceof ValidationError) || /^(?:SESSION|CONVERSATION|FIREWALL)_/.test(err.code)) return undefined;
  return `Not done: ${err.message.replace(/[.\s]*$/, '.')} Correct the arguments and make the call again.`;
}

function whyOf(c: VerifiedCheck): Pick<ToolRun, 'verification' | 'cantVerify'> {
  return { ...(c.verification ? { verification: c.verification } : {}), ...(c.verdict.cantVerify ? { cantVerify: c.verdict.cantVerify } : {}) };
}

function errorOf(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function within(timeoutMs: number, o: InspectOptions): { signal?: AbortSignal; timeoutMs: number; totalTimeoutMs: number } {
  return { ...signalOf(o), timeoutMs, totalTimeoutMs: timeoutMs };
}

function signalOf(o: InspectOptions): { signal?: AbortSignal } {
  return o.signal ? { signal: o.signal } : {};
}

/** What was already logged in this process. The server's warnings are a few fixed sentences; the cap is a backstop. */
const logged = new Set<string>();
const MAX_LOGGED = 100;

/** Logs each distinct message once per process. Never fails the call. */
function logOnce(message: string): void {
  if (logged.has(message) || logged.size >= MAX_LOGGED) return;
  logged.add(message);
  try {
    console.warn(`[autessa/firewall] ${message}`);
  } catch {
    // A broken console must not break a check.
  }
}

function logWarningsOnce(verdict: Pick<InspectResponse, 'warnings'> | null | undefined): void {
  const warnings: unknown = verdict?.warnings;
  if (!Array.isArray(warnings)) return;
  for (const w of warnings) if (typeof w === 'string' && w) logOnce(`inspect warning: ${w}`);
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
      : v.errors && (typeof v.errors !== 'object' || Object.keys(v.errors).length > 0)
        ? 'carried errors'
        : typeof v.action !== 'string' || !v.action
          ? 'had no action'
          : undefined;
  if (why) throw badResponse(why);
}

function badResponse(why: string): AutessaError {
  return new AutessaError({
    status: 200,
    code: 'BAD_RESPONSE',
    message: `The firewall's response ${why}, so it can't be trusted. Check AUTESSA_BASE_URL and any proxy in between.`,
  });
}

/** The text to show instead of a blocked one: the server's `safeReply`, else `fallback`. */
export function safeReplyOf(verdict: Pick<InspectResponse, 'safeReply'> | undefined, fallback: string): string {
  const reply = verdict?.safeReply;
  return typeof reply === 'string' && reply.trim() ? reply : fallback;
}

/** Base64-encodes raw audio for `inspect({ phase: 'VOICE', audioB64 })`. */
export function audioToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

/**
 * Names of the tools a TOOL_DEFINITIONS verdict says to withhold, from the ones you checked. Every one of them when the
 * verdict names none, or can't be understood. Two servers can use the same name, so prefer {@link Firewall.toolsToOffer}.
 */
export function withheldToolNames(verdict: InspectResponse, tools: ReadonlyArray<{ name: string; server?: string }> = []): Set<string> {
  const d = decide(verdict, { phase: 'TOOL_DEFINITIONS' });
  if (!d.proceed) return new Set(tools.map((t) => t.name));
  const named = new Set<string>();
  for (const entry of d.withheldTools) {
    const matches = tools.filter((t) => entry === t.name || entry === `${t.server ?? ''}/${t.name}`);
    if (matches.length === 0) named.add(entry.includes('/') ? entry.slice(entry.lastIndexOf('/') + 1) : entry);
    for (const t of matches) named.add(t.name);
  }
  return named;
}
