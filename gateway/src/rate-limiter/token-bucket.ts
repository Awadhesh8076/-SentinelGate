import { Clock, RateLimiter, RateLimitResult } from './types';

interface TokenBucketEntry {
  tokens: number;
  lastRefill: number;
}

export interface TokenBucketOptions {
  capacity: number;
  refillRatePerSecond: number;
  inactiveTtlMs?: number;
  clock?: Clock;
}

/**
 * Token Bucket Rate Limiter
 *
 * Each client starts with a full bucket of `capacity` tokens.
 * Tokens refill continuously at `refillRatePerSecond` up to `capacity`.
 * Each allowed request consumes 1 token.
 */
export class TokenBucketRateLimiter implements RateLimiter {
  private readonly capacity: number;
  private readonly refillRatePerSecond: number;
  private readonly inactiveTtlMs: number;
  private readonly clock: Clock;
  private readonly store = new Map<string, TokenBucketEntry>();

  constructor(options: TokenBucketOptions) {
    if (options.capacity <= 0) {
      throw new Error('TokenBucketRateLimiter: capacity must be greater than 0');
    }
    if (options.refillRatePerSecond <= 0) {
      throw new Error('TokenBucketRateLimiter: refillRatePerSecond must be greater than 0');
    }

    this.capacity = options.capacity;
    this.refillRatePerSecond = options.refillRatePerSecond;
    // Once a client has been idle long enough to fully refill (x2 buffer), evicting it is safe.
    const fullRefillMs = Math.ceil((options.capacity / options.refillRatePerSecond) * 1000);
    this.inactiveTtlMs = options.inactiveTtlMs ?? Math.max(60_000, fullRefillMs * 2);
    this.clock = options.clock ?? (() => Date.now());
  }

  async consume(key: string): Promise<RateLimitResult> {
    const now = this.clock();
    const existing = this.store.get(key);

    let tokens: number;
    if (!existing) {
      tokens = this.capacity;
    } else {
      const elapsedSeconds = Math.max(0, (now - existing.lastRefill) / 1000);
      const refilled = elapsedSeconds * this.refillRatePerSecond;
      tokens = Math.min(this.capacity, existing.tokens + refilled);
    }

    if (tokens >= 1) {
      tokens -= 1;
      this.store.set(key, { tokens, lastRefill: now });

      const tokensToFull = this.capacity - tokens;
      const resetAt = now + Math.ceil((tokensToFull / this.refillRatePerSecond) * 1000);

      return {
        allowed: true,
        limit: this.capacity,
        remaining: Math.floor(tokens),
        retryAfterSeconds: 0,
        resetAt,
      };
    }

    // Keep the refilled fractional token count so progress toward the next token is not lost.
    this.store.set(key, { tokens, lastRefill: now });

    const missingTokens = 1 - tokens;
    const msUntilNextToken = Math.ceil((missingTokens / this.refillRatePerSecond) * 1000);
    const retryAfterSeconds = Math.max(1, Math.ceil(missingTokens / this.refillRatePerSecond));

    return {
      allowed: false,
      limit: this.capacity,
      remaining: 0,
      retryAfterSeconds,
      resetAt: now + msUntilNextToken,
    };
  }

  cleanup(now = this.clock()): number {
    let removed = 0;

    for (const [key, entry] of this.store.entries()) {
      if (now - entry.lastRefill >= this.inactiveTtlMs) {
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
