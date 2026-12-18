import {
  AutessaError,
  FIREWALL_ACTION_TABLE,
  FIREWALL_ACTION_TEXTS,
  type FirewallActionTableInstruction,
  type FirewallInstruction,
} from '@autessa/core';

/** The reply used for a stopped message or reply when neither the server nor the policy gives one. */
export const DEFAULT_SAFE_REPLY = "Sorry, I can't help with that.";

/** A step that waits: for the person to verify (`VERIFY`), or for an admin's decision (`APPROVE`). */
export interface FirewallHold {
  kind: 'VERIFY' | 'APPROVE';
  /** What to wait for: the challenge ID (`VERIFY`) or the approval ID (`APPROVE`). */
  id?: string;
}

/** What to do with one step of a turn. Made by {@link decide}. */
export interface FirewallDecision {
  /**
   * Use the original: send the message, run the tool, pass on its result, show the reply. For tool definitions: offer
   * the model the tools, except `withheldTools`; false means offer none of them.
   */
  proceed: boolean;
  /** Wait for this before going on. Set only when you said you can wait for its kind. */
  hold?: FirewallHold;
  /** Show the person this instead (a stopped message or reply). */
  reply?: string;
  /** Keep this in the history in place of the person's message. */
  tombstone?: string;
  /** Give the model this as the tool's result, so the call and its result stay paired. */
  toolResult?: string;
  /** End the turn without calling the model. */
  stopTurn: boolean;
  /** Don't give the model these tools, as `server/name` (the name alone when it has no server). */
  withheldTools: string[];
}

/** What your code can wait for. Anything you leave out is handled as a BLOCK. */
export interface DecideOptions {
  /** The step's phase. Known already for a verdict from this SDK; pass it for a copy. */
  phase?: string;
  /** You can ask the person to verify and then check the step again. Default false. */
  canVerify?: boolean;
  /** The same call can be made again later in the same session, once an admin approved it. Default false. */
  canApprove?: boolean;
}

/** The parts of a verdict a decision needs. */
export interface DecidableVerdict {
  action?: string | null | undefined;
  enforced?: boolean | null | undefined;
  instructions?: readonly unknown[] | null | undefined;
  safeReply?: string | null | undefined;
  withheldTools?: readonly string[] | null | undefined;
  eventId?: string | null | undefined;
  challenge?: { challengeId?: string | null | undefined } | null | undefined;
}

type Instruction = FirewallInstruction;

/**
 * Where a verdict from `inspect()` keeps the phase it was checked at. `Symbol.for` gives the same key in every copy
 * of this module (the ESM and CJS builds, or a nested version). The property is non-enumerable: it isn't serialized,
 * spread or compared.
 */
const PHASE_KEY = Symbol.for('autessa.firewall.phase');

export function rememberPhase(verdict: unknown, phase: string): void {
  if (!verdict || typeof verdict !== 'object') return;
  try {
    Object.defineProperty(verdict, PHASE_KEY, { value: phase, enumerable: false, configurable: true, writable: true });
  } catch {
    // A frozen verdict keeps no phase; pass it to stops() or decide() instead.
  }
}

function phaseOf(verdict: object): string | undefined {
  const phase = (verdict as Record<symbol, unknown>)[PHASE_KEY];
  return typeof phase === 'string' ? phase : undefined;
}

function safeReply(verdict: DecidableVerdict): string {
  return typeof verdict.safeReply === 'string' && verdict.safeReply.trim() ? verdict.safeReply : DEFAULT_SAFE_REPLY;
}

/** The action table's instructions for `action` at `phase`. An action or phase the table doesn't have is a BLOCK. */
function fromTable(action: string, phase: string | undefined, verdict: DecidableVerdict): Instruction[] {
  const cells = phase !== undefined && Object.hasOwn(FIREWALL_ACTION_TABLE, phase) ? FIREWALL_ACTION_TABLE[phase] : undefined;
  // Without a phase, use the one whose BLOCK stops the most: the turn ends with the safe reply. Its ALLOW and FLAG pass.
  const row = cells ?? FIREWALL_ACTION_TABLE['USER_INPUT']!;
  let cell = Object.hasOwn(row, action) ? row[action]! : row['BLOCK']!;
  if (!cell.instructions) cell = row[cell.actsAs ?? 'BLOCK'] ?? row['BLOCK']!;
  const fill = (i: FirewallActionTableInstruction): Instruction => {
    const out: Record<string, unknown> = { type: i.type };
    if (i.kind) out['kind'] = i.kind;
    if (i.textKey) out['text'] = i.textKey === 'safeReply' ? safeReply(verdict) : FIREWALL_ACTION_TEXTS[i.textKey];
    if (i.type === 'hold') out['id'] = i.kind === 'APPROVE' ? verdict.eventId : verdict.challenge?.challengeId;
    if (i.type === 'withhold_tools') out['tools'] = [...(verdict.withheldTools ?? [])];
    if (i.otherwise) out['otherwise'] = i.otherwise.map(fill);
    return out as Instruction;
  };
  return (cell.instructions ?? []).map(fill);
}

const KNOWN: ReadonlySet<string> = new Set([
  'pass',
  'replace',
  'hold',
  'stop_turn',
  'tombstone',
  'withhold_tools',
  'synthetic_tool_result',
]);

/** True when every instruction, and every one inside a hold's `otherwise`, is one this SDK can follow. */
function readable(list: unknown): list is Instruction[] {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.every((i) => {
      if (!i || typeof i !== 'object' || !KNOWN.has((i as Instruction).type)) return false;
      const { otherwise } = i as Instruction;
      return otherwise === undefined || otherwise === null || readable(otherwise);
    })
  );
}

/** The server's instructions, else the action table's. A list with anything unknown in it is a BLOCK. */
function instructionsOf(verdict: DecidableVerdict, phase: string | undefined): Instruction[] {
  if (verdict.instructions !== undefined && verdict.instructions !== null) {
    return readable(verdict.instructions) ? [...verdict.instructions] : fromTable('BLOCK', phase, verdict);
  }
  if (verdict.enforced === false) return [{ type: 'pass' }];
  const list = fromTable(verdict.action || 'BLOCK', phase, verdict);
  // The server can withhold a tool on a milder action too, so its list counts whatever the action is.
  if (phase === 'TOOL_DEFINITIONS' && verdict.withheldTools?.length && !list.some((i) => i.type === 'withhold_tools')) {
    return fromTable('BLOCK', phase, verdict);
  }
  return list;
}

/**
 * What to do with the step a verdict is about. It follows the server's `instructions`, so your code never has to
 * compare actions.
 *
 *   const d = decide(await firewall.checkToolCall(conversationId, 'refund', args));
 *   const result = d.proceed ? await refund(args) : d.toolResult;
 *
 * - An instruction or action this SDK doesn't know stops the step, as a BLOCK does.
 * - Say what you can wait for with `canVerify` and `canApprove`. A hold you can't wait for is a BLOCK.
 * - In monitor mode everything proceeds.
 */
export function decide(verdict: DecidableVerdict, options: DecideOptions = {}): FirewallDecision {
  const phase = typeof options.phase === 'string' ? options.phase : phaseOf(verdict);
  let list = instructionsOf(verdict, phase);
  const hold = list.find((i) => i.type === 'hold');
  if (hold) {
    const canWait = (hold.kind === 'VERIFY' && options.canVerify) || (hold.kind === 'APPROVE' && options.canApprove);
    if (!canWait) {
      // `otherwise` replaces the whole list. A hold inside it would be no way out, so that is a BLOCK too.
      const otherwise = hold.otherwise;
      list =
        readable(otherwise) && !otherwise.some((i) => i.type === 'hold' || i.type === 'pass')
          ? otherwise
          : fromTable('BLOCK', phase, verdict);
    }
  }
  const out: FirewallDecision = { proceed: true, stopTurn: false, withheldTools: [] };
  for (const i of list) {
    switch (i.type) {
      case 'pass':
        break;
      case 'withhold_tools':
        out.withheldTools.push(...(i.tools ?? []));
        // Told to withhold tools but not which ones: use none of them.
        if (!i.tools?.length) out.proceed = false;
        break;
      case 'hold':
        out.proceed = false;
        out.hold = { kind: i.kind as FirewallHold['kind'], ...(i.id ? { id: i.id } : {}) };
        break;
      case 'stop_turn':
        out.proceed = false;
        out.stopTurn = true;
        break;
      case 'replace':
        out.proceed = false;
        out.reply = i.text || safeReply(verdict);
        break;
      case 'tombstone':
        out.proceed = false;
        out.tombstone = i.text || FIREWALL_ACTION_TEXTS['messageRemoved']!;
        break;
      default: // synthetic_tool_result: anything else was turned into a BLOCK above
        out.proceed = false;
        out.toolResult =
          i.text || FIREWALL_ACTION_TEXTS[phase === 'TOOL_RESULT' ? 'resultRemoved' : 'toolBlocked']!;
    }
  }
  return out;
}

/**
 * True when the step must not go ahead as it is: the message isn't sent on, the tool doesn't run, its result or the
 * reply is replaced, or some tools are withheld. {@link decide} says what to do instead. Always false in monitor mode.
 * An action this SDK doesn't know stops.
 *
 * The phase is known for a verdict returned by this SDK. For one you got another way (a copy, a cache), pass `phase`.
 * A `phase` that isn't a string is ignored, so `verdicts.some(stops)` works.
 */
export function stops(verdict: DecidableVerdict | null | undefined, phase?: string): boolean {
  if (!verdict) return false;
  const d = decide(verdict, typeof phase === 'string' ? { phase } : {});
  return !d.proceed || d.withheldTools.length > 0;
}

/**
 * True when your own fail setting (fail open or closed) may decide what happens after `err`: Autessa couldn't be
 * reached, timed out, was overloaded, or failed.
 *
 * False when the check must count as a stop whatever that setting says: a refused session id, an answer that can't be
 * read as a verdict, a key or request problem, or an account out of credit.
 */
export function failModeApplies(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { status, code } = err as Partial<AutessaError>;
  if (typeof status !== 'number' || typeof code !== 'string') return (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
  if (code === 'SESSION_RATE_LIMITED') return true;
  if (code.startsWith('SESSION_') || code === 'BAD_RESPONSE' || code === 'invalid_response' || code === 'no_fetch') return false;
  return status === 0 || status === 408 || status === 429 || status >= 500;
}
