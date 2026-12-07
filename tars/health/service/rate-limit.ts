/**
 * In-memory fixed-window limiter. The service is a single process behind Caddy, so memory is enough;
 * a restart resets the counters, which is acceptable for a one-user endpoint.
 */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 10_000,
  ) {}

  /** Counts one hit for `key`. Returns false when the key is over the limit in the current window. */
  hit(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (!entry || now - entry.windowStart >= this.windowMs) {
      if (!entry && this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }

  /** True when the key is already over the limit (does not count a hit). */
  blocked(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    return !!entry && now - entry.windowStart < this.windowMs && entry.count >= this.limit;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.hits) if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    // Still full (many live keys): drop everything rather than grow without bound.
    if (this.hits.size >= this.maxKeys) this.hits.clear();
  }
}
