import Redis from 'ioredis';
import { RateLimiter, RateLimitResult } from '../types';

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local ttl_seconds = tonumber(ARGV[3])

-- 1. Obtain current time from Redis server (seconds + microseconds -> ms)
local time = redis.call('TIME')
local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

-- 2. Read existing bucket state from Redis Hash
local state = redis.call('HMGET', key, 'tokens', 'last_refill')
local stored_tokens = state[1]
local stored_last_refill = state[2]

local tokens
if stored_tokens == false or stored_last_refill == false then
  -- 3. Initialize a new full bucket when no state exists
  tokens = capacity
else
  -- 4. Refill tokens based on elapsed time, capped at maximum capacity
  local elapsed_seconds = math.max(0, (now_ms - tonumber(stored_last_refill)) / 1000)
  local refilled = elapsed_seconds * refill_rate
  tokens = math.min(capacity, tonumber(stored_tokens) + refilled)
end

local allowed = 0
local remaining = 0
local retry_after_seconds = 0
local reset_at = now_ms

if tokens >= 1 then
  -- 5. Consume one token for an accepted request
  allowed = 1
  tokens = tokens - 1
  remaining = math.floor(tokens)
  local tokens_to_full = capacity - tokens
  reset_at = now_ms + math.ceil((tokens_to_full / refill_rate) * 1000)
else
  -- 6. Reject request when insufficient tokens are available
  allowed = 0
  remaining = 0
  local missing = 1 - tokens
  local ms_until_token = math.ceil((missing / refill_rate) * 1000)
  retry_after_seconds = math.max(1, math.ceil(missing / refill_rate))
  reset_at = now_ms + ms_until_token
end

-- 7. Persist updated bucket state and refresh TTL
redis.call('HSET', key, 'tokens', tostring(tokens), 'last_refill', tostring(now_ms))
redis.call('EXPIRE', key, ttl_seconds)

return { allowed, remaining, retry_after_seconds, reset_at }
`;

export interface RedisTokenBucketOptions {
  redis: Redis;
  keyPrefix: string;
  capacity: number;
  refillRatePerSecond: number;
  ttlSeconds?: number;
}

export class RedisTokenBucketRateLimiter implements RateLimiter {
  private readonly redis: Redis;
  private readonly keyPrefix: string;
  private readonly capacity: number;
  private readonly refillRatePerSecond: number;
  private readonly ttlSeconds: number;

  constructor(options: RedisTokenBucketOptions) {
    if (options.capacity <= 0) {
      throw new Error('RedisTokenBucketRateLimiter: capacity must be greater than 0');
    }
    if (options.refillRatePerSecond <= 0) {
      throw new Error('RedisTokenBucketRateLimiter: refillRatePerSecond must be greater than 0');
    }

    this.redis = options.redis;
    this.keyPrefix = options.keyPrefix;
    this.capacity = options.capacity;
    this.refillRatePerSecond = options.refillRatePerSecond;
    const fullRefillSec = Math.ceil(options.capacity / options.refillRatePerSecond);
    this.ttlSeconds = options.ttlSeconds ?? Math.max(60, fullRefillSec * 2);
  }

  async consume(clientId: string): Promise<RateLimitResult> {
    const key = `${this.keyPrefix}:${clientId}`;
    const raw = (await this.redis.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      this.capacity,
      this.refillRatePerSecond,
      this.ttlSeconds,
    )) as [number, number, number, number];

    return {
      allowed: Number(raw[0]) === 1,
      limit: this.capacity,
      remaining: Number(raw[1]),
      retryAfterSeconds: Number(raw[2]),
      resetAt: Number(raw[3]),
    };
  }
}
