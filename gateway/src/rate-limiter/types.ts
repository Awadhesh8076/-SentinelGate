export type Clock = () => number;

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt?: number;
}

export interface RateLimiter {
  consume(key: string): Promise<RateLimitResult>;
  cleanup?(now?: number): number;
}

export interface FixedWindowPolicyConfig {
  algorithm: 'fixed-window';
  limit: number;
  windowMs: number;
}

export interface TokenBucketPolicyConfig {
  algorithm: 'token-bucket';
  capacity: number;
  refillRatePerSecond: number;
  inactiveTtlMs?: number;
}

export interface SlidingWindowLogPolicyConfig {
  algorithm: 'sliding-window-log';
  limit: number;
  windowMs: number;
}

export type RateLimitPolicyConfig =
  | FixedWindowPolicyConfig
  | TokenBucketPolicyConfig
  | SlidingWindowLogPolicyConfig;

export interface RouteRateLimitPolicy {
  id: string;
  prefix: string;
  config: RateLimitPolicyConfig;
}
