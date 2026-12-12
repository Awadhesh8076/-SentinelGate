import { Clock, RateLimiter, RateLimitResult } from './types';

interface FixedWindowEntry {
  count: number;
  windowStart: number;
}

export interface FixedWindowOptions {
  limit: number;
  windowMs: number;
  clock?: Clock;
}

/**
 * Fixed Window Rate Limiter
 *
 * Divides time into fixed intervals (windows) of `windowMs` milliseconds.
 * Each client key gets a counter for the current window.
 *
 * Boundary Burst Problem:
 * Because counters reset sharply at window boundaries, a client can send
 * `limit` requests at the very end of window N and another `limit` requests
 * at the very start of window N+1, achieving 2x the intended rate across
 * the boundary.
 */
export class FixedWindowRateLimiter implements RateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: Clock;
  private readonly store = new Map<string, FixedWindowEntry>();

  constructor(options: FixedWindowOptions) {
    if (options.limit <= 0) {
      throw new Error('FixedWindowRateLimiter: limit must be greater than 0');
    }
    if (options.windowMs <= 0) {
      throw new Error('FixedWindowRateLimiter: windowMs must be greater than 0');
    }

    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.clock = options.clock ?? (() => Date.now());
  }

  async consume(key: string): Promise<RateLimitResult> {
    const now = this.clock();
    const windowStart = Math.floor(now / this.windowMs) * this.windowMs;
    const resetAt = windowStart + this.windowMs;

    const existing = this.store.get(key);
    const entry: FixedWindowEntry =
      !existing || existing.windowStart !== windowStart
        ? { count: 0, windowStart }
        : existing;

    if (entry.count < this.limit) {
      entry.count += 1;
      this.store.set(key, entry);

      return {
        allowed: true,
        limit: this.limit,
        remaining: this.limit - entry.count,
        retryAfterSeconds: 0,
        resetAt,
      };
    }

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
    const currentWindowStart = Math.floor(now / this.windowMs) * this.windowMs;
    let removed = 0;

    for (const [key, entry] of this.store.entries()) {
      if (entry.windowStart < currentWindowStart) {
        this.store.delete(key);
        removed += 1;
      }
    }

    return removed;
  }

  get size(): number {
    return this.store.size;
  }
}
