import {
  FixedWindowPolicyConfig,
  RateLimitPolicyConfig,
  SlidingWindowLogPolicyConfig,
  TokenBucketPolicyConfig,
} from '../rate-limiter/types';

export type PolicyMethod = 'ALL' | 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export const VALID_POLICY_METHODS: readonly PolicyMethod[] = [
  'ALL',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
];

export type PolicyAlgorithm = 'fixed-window' | 'token-bucket' | 'sliding-window-log';

export interface BaseDynamicPolicy {
  id: string;
  name: string;
  routePattern: string;
  method: PolicyMethod;
  enabled: boolean;
  version: number;
  isDefault?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FixedWindowDynamicPolicy extends BaseDynamicPolicy {
  algorithm: 'fixed-window';
  config: FixedWindowPolicyConfig;
}

export interface TokenBucketDynamicPolicy extends BaseDynamicPolicy {
  algorithm: 'token-bucket';
  config: TokenBucketPolicyConfig;
}

export interface SlidingWindowLogDynamicPolicy extends BaseDynamicPolicy {
  algorithm: 'sliding-window-log';
  config: SlidingWindowLogPolicyConfig;
}

export type DynamicRateLimitPolicy =
  | FixedWindowDynamicPolicy
  | TokenBucketDynamicPolicy
  | SlidingWindowLogDynamicPolicy;

export interface CreatePolicyInput {
  id?: string;
  name: string;
  routePattern: string;
  method?: string;
  algorithm: PolicyAlgorithm;
  limit?: number;
  windowMs?: number;
  capacity?: number;
  refillRatePerSecond?: number;
  enabled?: boolean;
}

export interface UpdatePolicyInput {
  name?: string;
  routePattern?: string;
  method?: string;
  algorithm?: PolicyAlgorithm;
  limit?: number;
  windowMs?: number;
  capacity?: number;
  refillRatePerSecond?: number;
  enabled?: boolean;
  expectedVersion?: number;
}

export type PolicyConfig = RateLimitPolicyConfig;
