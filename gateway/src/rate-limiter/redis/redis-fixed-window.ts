import Redis from 'ioredis';
import { RateLimiter, RateLimitResult } from '../types';

const FIXED_WINDOW_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local ttl_seconds = tonumber(ARGV[3])

-- 1. Obtain current time from Redis server so all instances share identical boundaries
local time = redis.call('TIME')
local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local window_start = math.floor(now_ms / window_ms) * window_ms
local reset_at = window_start + window_ms

-- 2. Read existing counter and its window_start
local state = redis.call('HMGET', key, 'count', 'window_start')
local stored_count = state[1]
local stored_window = state[2]

local count = 0
if stored_count ~= false and stored_window ~= false and tonumber(stored_window) == window_start then
  count = tonumber(stored_count)
end

if count < limit then
  -- 3. Increment counter and persist with TTL
  count = count + 1
  redis.call('HSET', key, 'count', tostring(count), 'window_start', tostring(window_start))
  redis.call('EXPIRE', key, ttl_seconds)

  return { 1, limit - count, 0, reset_at }
else
  -- 4. Reject request and compute seconds until the current fixed window ends
  local retry_after_seconds = math.max(1, math.ceil((reset_at - now_ms) / 1000))
  return { 0, 0, retry_after_seconds, reset_at }
end
`;

export interface RedisFixedWindowOptions {
  redis: Redis;
  keyPrefix: string;
  limit: number;
  windowMs: number;
  ttlSeconds?: number;
}

export class RedisFixedWindowRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private readonly keyPrefix: string;
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly ttlSeconds: number;

  constructor(options: RedisFixedWindowOptions) {
    if (options.limit <= 0) {
      throw new Error('RedisFixedWindowRateLimiter: limit must be greater than 0');
    }
    if (options.windowMs <= 0) {
      throw new Error('RedisFixedWindowRateLimiter: windowMs must be greater than 0');
    }

    this.redis = options.redis;
    this.keyPrefix = options.keyPrefix;
    this.limit = options.limit;
    this.windowMs = options.windowMs;
    this.ttlSeconds = options.ttlSeconds ?? Math.max(1, Math.ceil(options.windowMs / 1000));
  }

  async consume(clientId: string): Promise<RateLimitResult> {
    const key = `${this.keyPrefix}:${clientId}`;

    const raw = (await this.redis.eval(
      FIXED_WINDOW_LUA,
      1,
      key,
      this.limit,
      this.windowMs,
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
