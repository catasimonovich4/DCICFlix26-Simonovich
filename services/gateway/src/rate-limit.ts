/** Sliding window of `limit` events per `windowMs` and key, in memory (one gateway instance). */
export class RateLimiter {
  private readonly events = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records an event for `key` if allowed; otherwise says in how many seconds the next one is. */
  take(key: string): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const now = this.now();
    const recent = (this.events.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.events.set(key, recent);
      return { allowed: false, retryAfterSeconds: Math.ceil((recent[0]! + this.windowMs - now) / 1000) };
    }
    recent.push(now);
    this.events.set(key, recent);
    // Forget idle clients so the map does not grow with every address ever seen.
    if (this.events.size > 1_000) {
      for (const [other, times] of this.events) {
        if (times.every((at) => now - at >= this.windowMs)) this.events.delete(other);
      }
    }
    return { allowed: true };
  }
}
