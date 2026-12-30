import { type WaitingCall, conversationOf, stepOf } from './waiting';

/** Conversations with a held step that are remembered. The least recently used goes first. */
export const MAX_HELD_CONVERSATIONS = 10_000;
/** How much is remembered of one conversation, in characters. Past it, every step of that conversation counts as held. */
export const MAX_HELD_CHARS = 10_000;

/** A check of a tool call, or of what the tool returned. */
export type HeldStep = WaitingCall & { phase: string };

interface Held {
  steps: Set<string>;
  chars: number;
  /** There were too many to remember one by one. */
  every: boolean;
}

/**
 * The calls and results that the firewall held until the person verifies, in this process, so that no fail setting lets
 * the same step go ahead when Autessa can't be reached. Only an answer that lets it go ahead ends that.
 */
export class HeldSteps {
  private readonly conversations = new Map<string, Held>();

  hold(step: HeldStep): void {
    const conversation = conversationOf(step);
    const held = this.conversations.get(conversation) ?? { steps: new Set<string>(), chars: 0, every: false };
    this.conversations.delete(conversation); // re-inserted below, so the least recently used is first
    this.conversations.set(conversation, held);
    if (this.conversations.size > MAX_HELD_CONVERSATIONS) this.conversations.delete(this.conversations.keys().next().value!);
    const key = keyOf(step);
    if (held.every || held.steps.has(key)) return;
    held.steps.add(key);
    held.chars += key.length;
    if (held.chars > MAX_HELD_CHARS) {
      held.every = true;
      held.steps.clear();
    }
  }

  has(step: HeldStep): boolean {
    const held = this.conversations.get(conversationOf(step));
    return held !== undefined && (held.every || held.steps.has(keyOf(step)));
  }

  /** The firewall let this step go ahead. */
  release(step: HeldStep): void {
    const conversation = conversationOf(step);
    const held = this.conversations.get(conversation);
    const key = keyOf(step);
    if (!held?.steps.delete(key)) return;
    held.chars -= key.length;
    if (held.steps.size === 0) this.conversations.delete(conversation);
  }
}

function keyOf(step: HeldStep): string {
  return JSON.stringify([step.phase, stepOf(step)]);
}
