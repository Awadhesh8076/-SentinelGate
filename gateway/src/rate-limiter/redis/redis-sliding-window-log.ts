import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { RateLimiter, RateLimitResult } from '../types';

const SLIDING_WINDOW_LOG_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local member_id = ARGV[3]
local ttl_seconds = tonumber(ARGV[4])

-- 1. Obtain current time from Redis server in milliseconds
local time = redis.call('TIME')
local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window_start = now_ms - window_ms

-- 2. Remove expired request timestamps from the Sorted Set
redis.call('ZREMRANGEBYSCORE', key, 0, window_start)

-- 3. Count valid requests remaining in the current sliding window
local count = redis.call('ZCARD', key)

if count < limit then
  -- 4. Accept request using a unique member ID so simultaneous timestamps do not collide
  redis.call('ZADD', key, now_ms, member_id)
  redis.call('EXPIRE', key, ttl_seconds)

  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldest_ts = tonumber(oldest[2])
  local reset_at = oldest_ts + window_ms

  return { 1, limit - (count + 1), 0, reset_at }
else
  -- 5. Reject request and compute retry time from the oldest valid timestamp
  redis.call('EXPIRE', key, ttl_seconds)

  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldest_ts = tonumber(oldest[2])
  local reset_at = oldest_ts + window_ms
  local retry_after_seconds = math.max(1, math.ceil((reset_at - now_ms) / 1000))

  return { 0, 0, retry_after_seconds, reset_at }
end
`;

export interface RedisSlidingWindowLogOptions {
  redis: Redis;
  keyPrefix: string;
  limit: number;
  windowMs: number;
  ttlSeconds?: number;
}

export class RedisSlidingWindowLogRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private readonly keyPrefix: string;
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly ttlSeconds: number;

  constructor(options: RedisSlidingWindowLogOptions) {
    if (options.limit <= 0) {
      throw new Error('RedisSlidingWindowLogRateLimiter: limit must be greater than 0');
    }
    if (options.windowMs <= 0) {
      throw new Error('RedisSlidingWindowLogRateLimiter: windowMs must be greater than 0');
    }

    this.redis = options.redis;
    this.keyPrefix = options.keyPrefix;
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.ttlSeconds = options.ttlSeconds ?? Math.max(1, Math.ceil(options.windowMs / 1000));
  }

  async consume(clientId: string): Promise<RateLimitResult> {
    const key = `${this.keyPrefix}:${clientId}`;
    const memberId = randomUUID();

    const raw = (await this.redis.eval(
      SLIDING_WINDOW_LOG_LUA,
      1,
      key,
      this.limit,
      this.windowMs,
      memberId,
      this.ttlSeconds,
    )) as [number, number, number, number];

    return {
      allowed: Number(raw[0]) === 1,
      limit: this.limit,
      remaining: Number(raw[1]),
      retryAfterSeconds: Number(raw[2]),
      resetAt: Number(raw[3]),
    };
  }
}
