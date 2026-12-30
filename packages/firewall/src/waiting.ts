import { isMap } from './decision';

/** Most results kept for one conversation, and in all. The oldest go first when there are too many in all. */
export const MAX_WAITING_PER_CONVERSATION = 10;
export const MAX_WAITING = 200;
/** The longest result that is kept, in characters of JSON. */
export const MAX_WAITING_CHARS = 500_000;
/** How long a result is kept. After that, the same call runs the tool again. */
export const WAITING_MS = 60 * 60 * 1000;

/** What a result belongs to: one call, in one conversation, by one person. */
export interface WaitingCall {
  conversationId: string;
  subjectId?: string | null | undefined;
  firewallId?: string | null | undefined;
  /** The server the tool is on, as you name it in every check. */
  toolServer?: string | null | undefined;
  toolName: string;
  /** The arguments the tool ran with. */
  args: unknown;
}

interface Waiting {
  conversation: string;
  result: unknown;
  until: number;
  /** Settles when whoever asks about this result now is done. */
  busy: Promise<void>;
}

/** The same text for the same JSON value, whatever order its fields are in. */
export function canonicalJson(value: unknown): string {
  const write = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(write).join(',')}]`;
    if (!isMap(v)) return JSON.stringify(v);
    const fields = Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${write(v[k])}`);
    return `{${fields.join(',')}}`;
  };
  // Through JSON first, so that it is compared as it is sent.
  return write(JSON.parse(JSON.stringify(value ?? null) ?? 'null'));
}

/**
 * Results of tools that already ran, kept in this process until the firewall says that the model may have them. So the
 * tool never runs a second time for the same call. Nothing is written to disk, and a restart forgets them: the same call
 * then runs the tool again.
 */
export class WaitingResults {
  private readonly kept = new Map<string, Waiting>();

  /** Keeps a result. False when it is too large, or the conversation has too many waiting already. */
  keep(call: WaitingCall, result: unknown): boolean {
    const key = keyOf(call);
    const conversation = conversationOf(call);
    this.dropOld();
    if (this.kept.has(key)) return true; // the first one stays
    let size: number;
    try {
      size = JSON.stringify(result ?? null).length;
    } catch {
      return false;
    }
    if (size > MAX_WAITING_CHARS) return false;
    let same = 0;
    for (const w of this.kept.values()) if (w.conversation === conversation) same++;
    if (same >= MAX_WAITING_PER_CONVERSATION) return false;
    this.kept.set(key, { conversation, result, until: Date.now() + WAITING_MS, busy: Promise.resolve() });
    while (this.kept.size > MAX_WAITING) this.kept.delete(this.kept.keys().next().value!);
    return true;
  }

  /** Whether the result of this same call waits. */
  has(call: WaitingCall): boolean {
    this.dropOld();
    return this.kept.has(keyOf(call));
  }

  /**
   * Asks about the kept result of this call, one caller at a time. `ask` gets the result and says whether it was handed
   * out; it is then forgotten, and otherwise it goes on waiting. Undefined when nothing waits for this call.
   */
  async release<T>(call: WaitingCall, ask: (result: unknown) => Promise<{ released: boolean; value: T }>): Promise<{ value: T } | undefined> {
    const key = keyOf(call);
    for (;;) {
      this.dropOld();
      const waiting = this.kept.get(key);
      if (!waiting) return undefined;
      const { busy } = waiting;
      await busy;
      if (this.kept.get(key) !== waiting || waiting.busy !== busy) continue; // someone else was first
      let done!: () => void;
      waiting.busy = new Promise((resolve) => (done = resolve));
      try {
        const { released, value } = await ask(waiting.result);
        if (released && this.kept.get(key) === waiting) this.kept.delete(key);
        return { value };
      } finally {
        done();
      }
    }
  }

  private dropOld(): void {
    const now = Date.now();
    for (const [key, w] of this.kept) if (w.until <= now) this.kept.delete(key);
  }
}

/** The agent, the conversation and the person. */
export function conversationOf(c: WaitingCall): string {
  return JSON.stringify([c.firewallId ?? '', c.conversationId, c.subjectId ?? '']);
}

/** The tool and its arguments. */
export function stepOf(c: WaitingCall): string {
  return JSON.stringify([c.toolServer ?? '', c.toolName, canonicalJson(c.args ?? {})]);
}

function keyOf(c: WaitingCall): string {
  return conversationOf(c) + stepOf(c);
}
