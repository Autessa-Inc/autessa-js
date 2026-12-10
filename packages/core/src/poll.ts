import { TimeoutError } from './errors';
import { sleep } from './runtime';

export interface PollOptions {
  /** Wait between checks. Default 2000 ms. */
  intervalMs?: number;
  /** Give up after this long. Default 10 minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Replaces the wait between checks (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Calls `check` until `done(value)` is true, then returns the value.
 * Throws TimeoutError when `timeoutMs` passes first.
 */
export async function pollUntil<T>(
  check: () => Promise<T>,
  done: (value: T) => boolean,
  options: PollOptions = {},
  what = 'operation',
): Promise<T> {
  const interval = options.intervalMs ?? 2000;
  const timeout = options.timeoutMs ?? 10 * 60_000;
  const wait = options.sleep ?? ((ms: number) => sleep(ms, options.signal));
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (done(value)) return value;
    if (Date.now() - started + interval > timeout) {
      throw new TimeoutError({
        status: 0,
        code: 'poll_timeout',
        message: `Gave up waiting for the ${what} after ${Math.round(timeout / 1000)} s.`,
      });
    }
    await wait(interval);
  }
}
