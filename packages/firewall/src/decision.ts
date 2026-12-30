import {
  type AutessaError,
  FIREWALL_ACTION_TABLE,
  FIREWALL_ACTION_TEXTS,
  type FirewallActionTableInstruction,
} from '@autessa/core';

/** The reply used for a stopped message or reply when the server sends none. */
export const DEFAULT_SAFE_REPLY = "Sorry, I can't help with that.";

/** What the model reads when a tool doesn't run because the call couldn't be checked. */
export const UNCHECKED_CALL =
  "Not done: this can't be checked right now, so it doesn't run. Don't try another way. Tell the person it isn't available at the moment and they can try again later.";
/** What the model reads instead of a tool's result that couldn't be checked. */
export const UNCHECKED_RESULT =
  "The tool ran, but its result can't be checked right now, so it was held back. Don't run it again or try another way. Tell the person the answer isn't available at the moment.";

/** What the model reads instead of a tool's result that waits for the person, when it can't be kept for them. */
export const RESULT_NOT_KEPT =
  'The tool ran, but its result was held back, and it is too large, or too many results wait already, to keep it until the person verifies. Ask for fewer records at a time.';

/** A step that waits: for the person to verify (`VERIFY`), or for an admin's decision (`APPROVE`). */
export interface FirewallHold {
  kind: 'VERIFY' | 'APPROVE';
  /** What to wait for: the challenge ID (`VERIFY`) or the approval ID (`APPROVE`). */
  id: string;
}

/** What to do with one step of a turn. Made by {@link decide}. */
export interface FirewallDecision {
  /**
   * Go on: send the message, run the tool, pass on its result, show the reply. With `args`, run the tool with those.
   * For tool definitions: offer the model the tools, except `withheldTools`; false means offer none of them.
   */
  proceed: boolean;
  /**
   * Run the tool with these arguments, never with the ones you checked: something had to be taken out of them. Set only
   * with `canChangeArgs`, and then `proceed` is true. Keep them in the conversation's history too.
   */
  args?: Record<string, unknown>;
  /** Wait for this before going on. Set only when you said you can wait for its kind. */
  hold?: FirewallHold;
  /** Show the person this instead (a stopped message or reply, or a reply without what had to go). */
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

/** What your code can do. Anything you leave out is handled as a BLOCK. */
export interface DecideOptions {
  /** The step's phase. Known already for a verdict from this SDK; pass it for a copy. */
  phase?: string;
  /** You can ask the person to verify and then check the step again. Default false. */
  canVerify?: boolean;
  /** The same call can be made again later in the same conversation, once an admin approved it. Default false. */
  canApprove?: boolean;
  /**
   * You run the tool with the decision's `args` when it has them. Default false: such a call is stopped, because code
   * that runs its own copy of the arguments would run it with what had to be taken out.
   */
  canChangeArgs?: boolean;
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

interface Instruction {
  type: string;
  kind?: unknown;
  id?: unknown;
  text?: unknown;
  tools?: unknown;
  args?: unknown;
  otherwise?: Instruction[] | null;
}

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

export const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const textOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
const namesIn = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && t !== '') : []);

function safeReply(verdict: DecidableVerdict): string {
  return textOf(verdict.safeReply) ?? DEFAULT_SAFE_REPLY;
}

/** The action table's instructions for `action` at `phase`. An action or phase the table doesn't have is a BLOCK. */
function fromTable(action: string, phase: string | undefined, verdict: DecidableVerdict): Instruction[] {
  const cells = phase !== undefined && Object.hasOwn(FIREWALL_ACTION_TABLE, phase) ? FIREWALL_ACTION_TABLE[phase] : undefined;
  // Without a phase, use the one whose BLOCK stops the most: the turn ends with the safe reply.
  const row = cells ?? FIREWALL_ACTION_TABLE['USER_INPUT']!;
  let cell = Object.hasOwn(row, action) ? row[action]! : row['BLOCK']!;
  if (!cell.instructions) cell = row[cell.actsAs ?? 'BLOCK'] ?? row['BLOCK']!;
  const fill = (i: FirewallActionTableInstruction): Instruction => ({
    type: i.type,
    ...(i.kind ? { kind: i.kind } : {}),
    ...(i.textKey ? { text: i.textKey === 'safeReply' ? safeReply(verdict) : FIREWALL_ACTION_TEXTS[i.textKey] } : {}),
    ...(i.type === 'hold' ? { id: i.kind === 'APPROVE' ? verdict.eventId : verdict.challenge?.challengeId } : {}),
    ...(i.type === 'withhold_tools' ? { tools: namesIn(verdict.withheldTools) } : {}),
    ...(i.otherwise ? { otherwise: i.otherwise.map(fill) } : {}),
  });
  return (cell.instructions ?? []).map(fill);
}

/** The actions this SDK knows: the words of an agent's firewall config, and ALLOW. */
const ACTIONS: ReadonlySet<unknown> = new Set(['ALLOW', 'MONITOR', 'REDACT', 'VERIFY_FIRST', 'WAIT_FOR_APPROVAL', 'BLOCK']);
/** The ones a step goes on with as it is. */
const GOES_ON: ReadonlySet<unknown> = new Set(['ALLOW', 'MONITOR']);
const TYPES: ReadonlySet<unknown> = new Set(['pass', 'replace', 'hold', 'stop_turn', 'tombstone', 'withhold_tools', 'synthetic_tool_result']);

/** True when every instruction, and every one inside a hold's `otherwise`, is one this SDK can follow. */
function readable(list: unknown): list is Instruction[] {
  return (
    Array.isArray(list) &&
    list.length > 0 &&
    list.every(
      (i) =>
        isMap(i) &&
        TYPES.has(i['type']) &&
        // "pass" means do nothing, so next to something else the list contradicts itself.
        (i['type'] !== 'pass' || list.length === 1) &&
        (i['type'] !== 'hold' || i['kind'] === 'VERIFY' || i['kind'] === 'APPROVE') &&
        (i['otherwise'] === undefined || i['otherwise'] === null || readable(i['otherwise'])),
    )
  );
}

/** What an answer that can't be followed comes down to: a BLOCK, and for tool definitions, no tools at all. */
function notUnderstood(phase: string | undefined, verdict: DecidableVerdict): Instruction[] {
  return phase === 'TOOL_DEFINITIONS' ? [{ type: 'withhold_tools', tools: [] }] : fromTable('BLOCK', phase, verdict);
}

/** The server's instructions, else the action table's. Whatever can't be read, or contradicts the action, stops the step. */
function instructionsOf(verdict: DecidableVerdict, phase: string | undefined): Instruction[] {
  const block = (): Instruction[] => notUnderstood(phase, verdict);
  const { action, enforced, instructions } = verdict;
  if (!ACTIONS.has(action)) return block();
  let list: Instruction[];
  if (instructions !== undefined && instructions !== null) {
    if (!readable(instructions)) return block();
    list = [...instructions];
  } else if (enforced === false) {
    list = [{ type: 'pass' }];
  } else {
    list = fromTable(action as string, phase, verdict);
  }
  // Only a caller's voice is passed on whatever was found: what was heard counts at the next tool call.
  if (list[0]!.type === 'pass' && !GOES_ON.has(action) && enforced !== false && phase !== 'VOICE') return block();
  return list;
}

/** The arguments of a call that goes ahead changed: a `replace` with `args`, then what to do for code that can't change them. */
function changedArgs(action: unknown, phase: string | undefined, list: Instruction[]): Record<string, unknown> | undefined {
  const [first, ...rest] = list;
  if (action !== 'REDACT' || phase !== 'TOOL_CALL' || first?.type !== 'replace' || !isMap(first.args)) return undefined;
  return rest.length > 0 && rest.every((i) => i.type === 'synthetic_tool_result') ? first.args : undefined;
}

/**
 * What to do with the step a verdict is about. It follows the server's `instructions`, so your code never has to
 * compare actions.
 *
 *   const d = decide(await firewall.checkToolCall(conversationId, 'refund', args), { canChangeArgs: true });
 *   const result = d.proceed ? await refund(d.args ?? args) : d.toolResult;
 *
 * - Anything this SDK doesn't know, or that contradicts itself, stops the step, as a BLOCK does.
 * - Say what you can do with `canVerify`, `canApprove` and `canChangeArgs`. Without it, such a step is stopped.
 * - A step that is only recorded (MONITOR) proceeds.
 */
export function decide(verdict: DecidableVerdict, options: DecideOptions = {}): FirewallDecision {
  const phase = typeof options.phase === 'string' ? options.phase : phaseOf(verdict);
  const block = (): Instruction[] => notUnderstood(phase, verdict);
  let list = instructionsOf(verdict, phase);

  const args = changedArgs(verdict.action, phase, list);
  if (args) {
    if (options.canChangeArgs) return { proceed: true, args, stopTurn: false, withheldTools: [] };
    list = list.slice(1);
  }
  const hold = list.find((i) => i.type === 'hold');
  if (hold) {
    const canWait = (hold.kind === 'VERIFY' && options.canVerify) || (hold.kind === 'APPROVE' && options.canApprove);
    if (!canWait || !textOf(hold.id)) {
      // `otherwise` replaces the whole list. One that waits or passes would be no way out, so that is a BLOCK too.
      const { otherwise } = hold;
      list = readable(otherwise) && !otherwise.some((i) => i.type === 'hold' || i.type === 'pass') ? otherwise : block();
    }
  }
  // Text for the person has no place at a tool's step, nor arguments anywhere else.
  const toolStep = phase === 'TOOL_CALL' || phase === 'TOOL_RESULT';
  if (list.some((i) => i.type === 'replace' && (toolStep || (i.args !== undefined && i.args !== null)))) list = block();

  const out: FirewallDecision = { proceed: true, stopTurn: false, withheldTools: [] };
  for (const i of list) {
    if (i.type === 'pass') continue;
    if (i.type === 'withhold_tools') {
      const named = namesIn(i.tools);
      out.withheldTools.push(...named);
      // Told to withhold tools but not which ones: use none of them. At any other step, nothing may go on with this.
      if (named.length === 0 || phase !== 'TOOL_DEFINITIONS') out.proceed = false;
      continue;
    }
    out.proceed = false;
    if (i.type === 'hold') out.hold = { kind: i.kind as FirewallHold['kind'], id: i.id as string };
    else if (i.type === 'stop_turn') out.stopTurn = true;
    else if (i.type === 'replace') out.reply = textOf(i.text) ?? safeReply(verdict);
    else if (i.type === 'tombstone') out.tombstone = textOf(i.text) ?? FIREWALL_ACTION_TEXTS['messageRemoved']!;
    else out.toolResult = textOf(i.text) ?? FIREWALL_ACTION_TEXTS[phase === 'TOOL_RESULT' ? 'resultRemoved' : 'toolBlocked']!;
  }
  // The server's own list counts whatever the action is.
  if (phase === 'TOOL_DEFINITIONS' && verdict.enforced !== false) {
    out.withheldTools = [...new Set([...out.withheldTools, ...namesIn(verdict.withheldTools)])];
  }
  return out;
}

/**
 * True when the step must not go ahead as it is: the message isn't sent on, the tool doesn't run (or not with these
 * arguments), its result or the reply is replaced, or some tools are withheld. {@link decide} says what to do instead.
 * False when something was only recorded. An action this SDK doesn't know stops.
 *
 * The phase is known for a verdict returned by this SDK. For one you got another way (a copy, a cache), pass `phase`.
 * A `phase` that isn't a string is ignored, so `verdicts.some(stops)` works.
 */
export function stops(verdict: DecidableVerdict | null | undefined, phase?: string): boolean {
  if (!verdict) return false;
  const d = decide(verdict, typeof phase === 'string' ? { phase } : {});
  return !d.proceed || d.withheldTools.length > 0;
}

/** The code of the error for a step that was already held, and then couldn't be verified or checked again. */
export const STEP_STILL_HELD = 'STEP_STILL_HELD';

const NEVER_OPEN: ReadonlySet<string> = new Set(['BAD_RESPONSE', 'invalid_response', STEP_STILL_HELD]);
/** Status 0 is every error made on this side. Only these say that a request was sent and got no answer. */
const NO_ANSWER: ReadonlySet<string> = new Set(['connection_error', 'timeout']);

/**
 * True when your own fail setting (fail open or closed) may decide what happens after `err`: Autessa couldn't be
 * reached, didn't answer in time, or failed (a 5xx).
 *
 * False when the check must count as a stop whatever that setting says. That is every other answer: any 4xx, also for too
 * many requests or too many new conversations (a person could cause those themselves), a refused session id, an answer
 * that can't be read as a verdict, a problem with a key (also the one that signs requests), an account out of credit, or a
 * step that was already held.
 */
export function failModeApplies(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const { status, code } = err as Partial<AutessaError>;
  if (typeof status !== 'number' || typeof code !== 'string') return err.name === 'AbortError' || err.name === 'TimeoutError';
  if (code.startsWith('SESSION_') || NEVER_OPEN.has(code)) return false;
  return (status === 0 && NO_ANSWER.has(code)) || status >= 500;
}
