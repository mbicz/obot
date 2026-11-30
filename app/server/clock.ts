import type { Instant } from "../../contract/index.ts";

/**
 * The one source of wall-clock time in the server.
 *
 * Every timed rule — token and pairing-code expiry, idempotency retention, the
 * monthly budget period, cron slots, run leases and the watchdog — reads time
 * from here instead of calling `Date` directly, so a test can drive a year in
 * a millisecond and prove the rule fired, without sleeping and without a
 * flaky window.
 */
export interface Clock {
  /** Wall clock as an ISO-8601 instant. */
  now(): Instant;
  /** Wall clock as epoch milliseconds, for window and lease math. */
  ms(): number;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
  ms: () => Date.now(),
};

export interface ManualClock extends Clock {
  /** Jump to an absolute instant. */
  set(at: string | Date): void;
  /** Move forward (or back, with a negative value) by milliseconds. */
  advance(ms: number): void;
}

/**
 * A clock the caller moves by hand. `start` is copied, so mutating the Date the
 * test passed in never changes the clock behind its back.
 */
export function manualClock(start: string | Date = "2026-01-01T00:00:00.000Z"): ManualClock {
  let at = typeof start === "string" ? Date.parse(start) : start.getTime();
  if (!Number.isFinite(at)) throw new Error(`manualClock: invalid start ${String(start)}`);
  return {
    now: () => new Date(at).toISOString(),
    ms: () => at,
    set: (next) => {
      at = typeof next === "string" ? Date.parse(next) : next.getTime();
      if (!Number.isFinite(at)) throw new Error(`manualClock: invalid instant ${String(next)}`);
    },
    advance: (ms) => {
      at += ms;
    },
  };
}
