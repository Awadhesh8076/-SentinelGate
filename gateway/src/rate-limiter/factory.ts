import Redis from 'ioredis';
import { RateLimitStorageMode } from '../config';
import { FixedWindowRateLimiter } from './fixed-window';
import { RedisFixedWindowRateLimiter } from './redis/redis-fixed-window';
import { RedisSlidingWindowLogRateLimiter } from './redis/redis-sliding-window-log';
import { RedisTokenBucketRateLimiter } from './redis/redis-token-bucket';
import { SlidingWindowLogRateLimiter } from './sliding-window-log';
import { TokenBucketRateLimiter } from './token-bucket';
import {
  Clock,
  RateLimiter,
  RateLimitPolicyConfig,
  RouteRateLimitPolicy,
} from './types';

export function createRateLimiter(
  config: RateLimitPolicyConfig,
  clock?: Clock,
): RateLimiter {
  switch (config.algorithm) {
    case 'fixed-window':
      return new FixedWindowRateLimiter({
        limit: config.limit,
        windowMs: config.windowMs,
        clock,
      });
    case 'token-bucket':
      return new TokenBucketRateLimiter({
        capacity: config.capacity,
        refillRatePerSecond: config.refillRatePerSecond,
        inactiveTtlMs: config.inactiveTtlMs,
        clock,
      });
    case 'sliding-window-log':
      return new SlidingWindowLogRateLimiter({
        limit: config.limit,
        windowMs: config.windowMs,
        clock,
      });
  }
}

export interface CreatePolicyRateLimiterOptions {
  storage: RateLimitStorageMode;
  redis?: Redis;
  redisKeyPrefix?: string;
  clock?: Clock;
}

export function createPolicyRateLimiter(
  policy: RouteRateLimitPolicy,
  options: CreatePolicyRateLimiterOptions,
): RateLimiter {
  if (options.storage === 'memory') {
    return createRateLimiter(policy.config, options.clock);
  }

  if (!options.redis) {
    throw new Error('Redis client is required when RATE_LIMIT_STORAGE is "redis"');
  }

  const basePrefix = options.redisKeyPrefix ?? 'sentinelgate:rl';
  const keyPrefix = `${basePrefix}:${policy.id}:${policy.config.algorithm}`;

  switch (policy.config.algorithm) {
    case 'fixed-window':
      return new RedisFixedWindowRateLimiter({
        redis: options.redis,
        keyPrefix,
        limit: policy.config.limit,
        windowMs: policy.config.windowMs,
      });
    case 'token-bucket':
      return new RedisTokenBucketRateLimiter({
        redis: options.redis,
        keyPrefix,
        capacity: policy.config.capacity,
        refillRatePerSecond: policy.config.refillRatePerSecond,
      });
    case 'sliding-window-log':
      return new RedisSlidingWindowLogRateLimiter({
        redis: options.redis,
        keyPrefix,
        limit: policy.config.limit,
        windowMs: policy.config.windowMs,
      });
  }
}
