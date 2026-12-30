import { AutessaError, NotFoundError, type FirewallChallenge } from '@autessa/core';
import { STEP_STILL_HELD } from './decision';

/** What to ask the person. */
export interface VerifyQuestion {
  challengeId: string;
  /** What to show or say to them. */
  prompt?: string;
  /** How they may answer, as named in the agent's firewall config: `AUTHENTICATOR_CODE`, `WORD_OF_THE_DAY`, `PASSPHRASE`. */
  methods: string[];
  /** Wrong answers they can still give before they are locked out. */
  attemptsLeft?: number;
  /** When it can't be answered any more (an ISO time). The SDK stops waiting then. */
  expiresAt?: string;
  /**
   * Set when this isn't the first question: the last answer was wrong, was an authenticator code that had been used before
   * (`prompt` then says to wait for the next one), came too late, or one more method is needed.
   */
  again?: 'WRONG_ANSWER' | 'CODE_ALREADY_USED' | 'EXPIRED' | 'ANOTHER_METHOD';
  /** The tool that waits for it, when it is about one. */
  toolName?: string;
  /** Aborted when nobody waits for the answer any more. */
  signal: AbortSignal;
}

/**
 * What the person answered. A string is typed (or spoken, when the check said `voice`). Send the digits from a phone's
 * keypad as `{ answer, spoken: false }`. `null` means never mind: nothing is sent, and it doesn't count as a wrong answer.
 */
export type VerifyAnswer = string | { answer: string; spoken?: boolean; method?: FirewallMethod } | null | undefined;

/** A way to verify in your own app. */
export type FirewallMethod = 'AUTHENTICATOR_CODE' | 'WORD_OF_THE_DAY' | 'PASSPHRASE';

/**
 * Asks the person, outside the conversation: a masked field, a separate voice turn or the keypad. What they answer is a
 * secret, so never put it in the model's messages, the chat history or your logs.
 */
export type AskToVerify = (question: VerifyQuestion) => VerifyAnswer | Promise<VerifyAnswer>;

/**
 * How asking ended. `PASSED`: they verified, and the step was checked again. `DECLINED`: never mind. `EXPIRED`: nobody
 * answered in time. `LOCKED_OUT`: too many wrong answers. None of them says whether the step may go ahead.
 */
export type VerificationOutcome = 'PASSED' | 'DECLINED' | 'EXPIRED' | 'LOCKED_OUT';

/** What `handleChallenge` found. It never includes the answer. */
export interface ChallengeResult {
  /**
   * The answer was accepted. Run the original request again (the same `check*` call, with the same conversation id)
   * and do what the new verdict says. Never skip that second check: passing the challenge doesn't by itself allow
   * the step.
   */
  passed: boolean;
  /** `PASSED`, `FAILED`, `LOCKED`, `PENDING` or `EXPIRED`. One this SDK doesn't know means that they didn't pass. */
  status: string;
  /** Too many wrong answers: the person can't verify with this agent until `until`. Don't ask again. */
  locked: boolean;
  /** It couldn't be answered any more. Check the step again for a new challenge. */
  expired: boolean;
  /** Wrong answers left before the person is locked out, when the server counts them. */
  attemptsLeft?: number;
  /** With `FAILED`: `CODE_ALREADY_USED` when the authenticator code was right but used before. Have them wait for the next one. */
  reason?: string;
  /** When a lockout ends (an ISO time). */
  until?: string;
  /** The challenge that was answered. */
  challengeId: string;
}

const NEVER_MIND: ReadonlySet<string> = new Set(['never mind', 'nevermind', 'cancel', 'cancel it', 'cancel that', 'forget it', 'skip it', 'skip this']);

/** True when an answer to a verification only says never mind, in English. Nothing should be sent for it. */
export function isNeverMind(answer: string): boolean {
  const said = answer.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return NEVER_MIND.has(said);
}

/** A question is open for at least and at most this long, so a clock that is off neither skips it nor waits forever. */
const MIN_WAIT_MS = 60_000;
const MAX_WAIT_MS = 10 * 60_000;
/** Far above what a server lets anybody try. Past it, the step stays held. */
const MAX_QUESTIONS = 25;

export interface AskOptions {
  ask: AskToVerify;
  toolName?: string | undefined;
  /** The person speaks their answers. */
  voice?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

type HandleChallenge = (
  challengeId: string,
  answer: string,
  options: { spoken?: boolean; method?: FirewallMethod; signal?: AbortSignal },
) => Promise<ChallengeResult>;

/** How a held step came out. */
export interface Settled<T> {
  /** The server's last answer. */
  answer: T;
  verification?: VerificationOutcome;
  /** `LOCKED_OUT`: when the person can try again. */
  until?: string;
}

/**
 * Asks the person about a held step, and has it checked again after each answer that changes anything, until the server
 * no longer waits for them or they stop. The server's last answer decides, never this loop.
 *
 * @param first the answer that holds the step
 * @param again checks the same step again
 * @param holds the challenge an answer waits for; undefined when it waits for none
 */
export async function askUntilSettled<T>(
  first: T,
  again: () => Promise<T>,
  holds: (answer: T) => FirewallChallenge | undefined,
  handle: HandleChallenge,
  options: AskOptions,
): Promise<Settled<T>> {
  let answer = first;
  let verification: VerificationOutcome | undefined;
  let why: VerifyQuestion['again'];
  let left: number | undefined;
  for (let n = 0; n < MAX_QUESTIONS; n++) {
    const challenge = holds(answer);
    if (!challenge?.challengeId) return { answer, ...(verification ? { verification } : {}) };
    if (why !== 'WRONG_ANSWER' && why !== 'CODE_ALREADY_USED') left = challenge.attemptsLeft;
    const said = await askOnce(challenge, left, why, options);
    if (said === NOBODY) return { answer, verification: 'EXPIRED' };
    if (!said) return { answer, verification: 'DECLINED' };
    const { answer: text, ...how } = said;
    const result = await handle(challenge.challengeId, text, { spoken: options.voice === true, ...how, ...(options.signal ? { signal: options.signal } : {}) });
    if (result.status === 'FAILED') {
      why = result.reason === 'CODE_ALREADY_USED' ? 'CODE_ALREADY_USED' : 'WRONG_ANSWER';
      left = result.attemptsLeft;
      continue;
    }
    answer = await again();
    if (result.locked) return { answer, verification: 'LOCKED_OUT', ...(result.until ? { until: result.until } : {}) };
    if (result.passed) verification = 'PASSED';
    why = result.passed ? 'ANOTHER_METHOD' : result.expired ? 'EXPIRED' : undefined;
  }
  return { answer, verification: 'DECLINED' };
}

/** Said before the question when they gave an authenticator code that was used before. */
const CODE_USED = 'That code was already used. Wait for the next one.';

/** Nobody answered in time. Not a string, so no answer can be mistaken for it. */
const NOBODY = Symbol('nobody answered');

/** What they said; undefined for never mind. */
async function askOnce(
  challenge: FirewallChallenge,
  attemptsLeft: number | undefined,
  why: VerifyQuestion['again'],
  options: AskOptions,
): Promise<{ answer: string; spoken?: boolean; method?: FirewallMethod } | typeof NOBODY | undefined> {
  const over = new AbortController();
  const ends = Date.parse(challenge.expiresAt ?? '') - Date.now();
  const wait = Number.isNaN(ends) ? MAX_WAIT_MS : Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, ends));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  try {
    options.signal?.throwIfAborted();
    const stopped = new Promise<typeof NOBODY>((resolve, reject) => {
      timer = setTimeout(() => resolve(NOBODY), wait);
      aborted = (): void => reject(options.signal!.reason);
      options.signal?.addEventListener('abort', aborted, { once: true });
    });
    const question: VerifyQuestion = {
      challengeId: challenge.challengeId!,
      ...(why === 'CODE_ALREADY_USED' ? { prompt: [CODE_USED, challenge.prompt].filter(Boolean).join(' ') } : challenge.prompt ? { prompt: challenge.prompt } : {}),
      methods: challenge.methods ?? [],
      ...(typeof attemptsLeft === 'number' ? { attemptsLeft } : {}),
      ...(challenge.expiresAt ? { expiresAt: challenge.expiresAt } : {}),
      ...(why ? { again: why } : {}),
      ...(options.toolName ? { toolName: options.toolName } : {}),
      signal: over.signal,
    };
    const said = await Promise.race([Promise.resolve(options.ask(question)), stopped]);
    if (said === NOBODY) return said;
    const given = typeof said === 'string' ? { answer: said } : said;
    if (!given || !given.answer.trim() || isNeverMind(given.answer)) return undefined;
    return given;
  } finally {
    clearTimeout(timer);
    if (aborted) options.signal?.removeEventListener('abort', aborted);
    over.abort();
  }
}

/** The error for a held step that couldn't be verified or checked again. No fail setting lets the step go ahead then. */
export function stillHeld(err: unknown): AutessaError {
  if (err instanceof AutessaError && err.code === STEP_STILL_HELD) return err;
  const message = err instanceof Error ? err.message : String(err);
  const held = new AutessaError({
    status: err instanceof AutessaError ? err.status : 0,
    code: STEP_STILL_HELD,
    message: `The person has to verify first, and that couldn't be finished, so the step stays stopped. (${message})`,
  });
  return Object.assign(held, { cause: err });
}

export function isExpired(err: unknown): boolean {
  return err instanceof NotFoundError;
}

/** One question at a time in each conversation: calls that wait side by side are answered by one verification. */
export class Turns {
  private readonly last = new Map<string, Promise<void>>();

  /** Runs `work` after everything before it with the same key. `waited` says whether it had to wait. */
  async take<T>(key: string, work: (waited: boolean) => Promise<T>): Promise<T> {
    const before = this.last.get(key);
    let done!: () => void;
    const mine = new Promise<void>((resolve) => (done = resolve));
    const chain = before ? before.then(() => mine) : mine;
    this.last.set(key, chain);
    try {
      await before;
      return await work(before !== undefined);
    } finally {
      done();
      if (this.last.get(key) === chain) this.last.delete(key);
    }
  }
}
