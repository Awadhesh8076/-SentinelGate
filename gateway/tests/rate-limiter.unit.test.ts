import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FixedWindowRateLimiter } from '../src/rate-limiter/fixed-window';
import { TokenBucketRateLimiter } from '../src/rate-limiter/token-bucket';
import { SlidingWindowLogRateLimiter } from '../src/rate-limiter/sliding-window-log';

describe('FixedWindowRateLimiter', () => {
  it('allows requests within the limit and blocks excess requests', async () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({
      limit: 3,
      windowMs: 10_000,
      clock: () => now,
    });

    const r1 = await limiter.consume('client-1');
    const r2 = await limiter.consume('client-1');
    const r3 = await limiter.consume('client-1');
    const r4 = await limiter.consume('client-1');

    assert.equal(r1.allowed, true);
    assert.equal(r1.limit, 3);
    assert.equal(r1.remaining, 2);

    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 1);

    assert.equal(r3.allowed, true);
    assert.equal(r3.remaining, 0);

    assert.equal(r4.allowed, false);
    assert.equal(r4.remaining, 0);
    assert.equal(r4.retryAfterSeconds, 10);
  });

  it('resets counter when a new fixed window begins', async () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({
      limit: 2,
      windowMs: 10_000,
      clock: () => now,
    });

    assert.equal((await limiter.consume('client-1')).allowed, true);
    assert.equal((await limiter.consume('client-1')).allowed, true);
    assert.equal((await limiter.consume('client-1')).allowed, false);

    // Advance into the next window
    now += 10_000;
    const afterReset = await limiter.consume('client-1');
    assert.equal(afterReset.allowed, true);
    assert.equal(afterReset.remaining, 1);
  });

  it('isolates clients and cleans up expired entries', async () => {
    let now = 1_000_000;
    const limiter = new FixedWindowRateLimiter({
      limit: 1,
      windowMs: 10_000,
      clock: () => now,
    });

    assert.equal((await limiter.consume('client-a')).allowed, true);
    assert.equal((await limiter.consume('client-b')).allowed, true);
    assert.equal(limiter.size, 2);

    now += 10_000;
    const removed = limiter.cleanup(now);
    assert.equal(removed, 2);
    assert.equal(limiter.size, 0);
  });
});

describe('TokenBucketRateLimiter', () => {
  it('allows up to capacity, blocks when empty, and refills over time', async () => {
    let now = 1_000_000;
    const limiter = new TokenBucketRateLimiter({
      capacity: 3,
      refillRatePerSecond: 1,
      clock: () => now,
    });

    assert.equal((await limiter.consume('client-1')).remaining, 2);
    assert.equal((await limiter.consume('client-1')).remaining, 1);
    assert.equal((await limiter.consume('client-1')).remaining, 0);

    const blocked = await limiter.consume('client-1');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.equal(blocked.retryAfterSeconds, 1);

    // Advance 500ms -> 0.5 tokens (still < 1, blocked)
    now += 500;
    const stillBlocked = await limiter.consume('client-1');
    assert.equal(stillBlocked.allowed, false);
    assert.equal(stillBlocked.retryAfterSeconds, 1);

    // Advance another 500ms -> 1.0 token (allowed)
    now += 500;
    const refilled = await limiter.consume('client-1');
    assert.equal(refilled.allowed, true);
    assert.equal(refilled.remaining, 0);
  });

  it('never exceeds maximum bucket capacity and calculates fractional retry time', async () => {
    let now = 1_000_000;
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillRatePerSecond: 0.5, // 1 token every 2 seconds
      clock: () => now,
    });

    // Advance 60 seconds; tokens must remain capped at capacity = 2
    now += 60_000;
    const r1 = await limiter.consume('client-1');
    const r2 = await limiter.consume('client-1');
    const r3 = await limiter.consume('client-1');

    assert.equal(r1.allowed, true);
    assert.equal(r1.remaining, 1);
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 0);
    assert.equal(r3.allowed, false);
    assert.equal(r3.retryAfterSeconds, 2);
  });

  it('isolates clients and cleans up inactive entries', async () => {
    let now = 1_000_000;
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillRatePerSecond: 1,
      inactiveTtlMs: 10_000,
      clock: () => now,
    });

    await limiter.consume('client-a');
    await limiter.consume('client-b');
    assert.equal(limiter.size, 2);

    now += 10_000;
    const removed = limiter.cleanup(now);
    assert.equal(removed, 2);
    assert.equal(limiter.size, 0);
  });
});

describe('SlidingWindowLogRateLimiter', () => {
  it('enforces limit and expires old timestamps smoothly', async () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowLogRateLimiter({
      limit: 3,
      windowMs: 60_000,
      clock: () => now,
    });

    // Request 1 at t = 0
    assert.equal((await limiter.consume('client-1')).remaining, 2);

    // Requests 2 and 3 at t = 10_000
    now += 10_000;
    assert.equal((await limiter.consume('client-1')).remaining, 1);
    assert.equal((await limiter.consume('client-1')).remaining, 0);

    // At t = 59_999, request 1 is still in window -> blocked, retryAfterSeconds = 1
    now = 1_059_999;
    const blocked = await limiter.consume('client-1');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 1);

    // At t = 60_000, request 1 expires -> 1 new request allowed
    now = 1_060_000;
    const allowed = await limiter.consume('client-1');
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.remaining, 0);
  });

  it('isolates clients and cleans up expired logs', async () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowLogRateLimiter({
      limit: 2,
      windowMs: 60_000,
      clock: () => now,
    });

    await limiter.consume('client-a');
    await limiter.consume('client-b');
    assert.equal(limiter.size, 2);

    now += 60_000;
    const removed = limiter.cleanup(now);
    assert.equal(removed, 2);
    assert.equal(limiter.size, 0);
  });
});
