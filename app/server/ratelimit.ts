/**
 * A small fixed-window limiter for unauthenticated routes. The clock is a
 * parameter so the behaviour is deterministic in tests.
 */
export class RateLimiter {
  readonly #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const hit = this.#hits.get(key);
    if (!hit || hit.resetAt <= now) {
      this.#prune(now);
      this.#hits.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (hit.count >= this.max) return false;
    hit.count++;
    return true;
  }

  retryAfter(key: string, now = Date.now()): number {
    const hit = this.#hits.get(key);
    return hit && hit.resetAt > now ? Math.ceil((hit.resetAt - now) / 1000) : 0;
  }

  #prune(now: number): void {
    if (this.#hits.size < 1024) return;
    for (const [key, hit] of this.#hits) if (hit.resetAt <= now) this.#hits.delete(key);
  }
}
