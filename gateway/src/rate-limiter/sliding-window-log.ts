import { Clock, RateLimiter, RateLimitResult } from './types';

export interface SlidingWindowLogOptions {
  limit: number;
  windowMs: number;
  clock?: Clock;
}

/**
 * Sliding Window Log Rate Limiter
 *
 * Stores the exact timestamp of each accepted request for a client.
 * Before evaluating a new request, timestamps older than `now - windowMs`
 * are removed. Avoids the Fixed Window boundary burst problem.
 */
export class SlidingWindowLogRateLimiter implements RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: Clock;
  private readonly store = new Map<string, number[]>();

  constructor(options: SlidingWindowLogOptions) {
    if (options.limit <= 0) {
      throw new Error('SlidingWindowLogRateLimiter: limit must be greater than 0');
    }
    if (options.windowMs <= 0) {
      throw new Error('SlidingWindowLogRateLimiter: windowMs must be greater than 0');
    }

    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.clock = options.clock ?? (() => Date.now());
  }

  async consume(key: string): Promise<RateLimitResult> {
    const now = this.clock();
    const windowStart = now - this.windowMs;

    const existing = this.store.get(key) ?? [];
    const validTimestamps = existing.filter((ts) => ts > windowStart);

    if (validTimestamps.length < this.limit) {
      validTimestamps.push(now);
      this.store.set(key, validTimestamps);

      const oldestTs = validTimestamps[0];
      const resetAt = oldestTs + this.windowMs;

      return {
        allowed: true,
        limit: this.limit,
        remaining: this.limit - validTimestamps.length,
        retryAfterSeconds: 0,
        resetAt,
      };
    }

    this.store.set(key, validTimestamps);
    const oldestTs = validTimestamps[0];
    const resetAt = oldestTs + this.windowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));

    return {
      allowed: false,
      limit: this.limit,
      remaining: 0,
      retryAfterSeconds,
      resetAt,
    };
  }

  cleanup(now = this.clock()): number {
    const windowStart = now - this.windowMs;
    let removed = 0;

    for (const [key, timestamps] of this.store.entries()) {
      const valid = timestamps.filter((ts) => ts > windowStart);
      if (valid.length === 0) {
        this.store.delete(key);
        removed += 1;
      } else if (valid.length !== timestamps.length) {
        this.store.set(key, valid);
      }
    }

    return removed;
  }

  get size(): number {
    return this.store.size;
  }
}
