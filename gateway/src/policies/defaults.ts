import { RouteRateLimitPolicy } from '../rate-limiter/types';
import { DynamicRateLimitPolicy } from './types';

const DEFAULT_TIMESTAMP = '2026-01-01T00:00:00.000Z';

export const defaultDynamicPolicies: DynamicRateLimitPolicy[] = [
  {
    id: 'users-policy',
    name: 'Default Users Token Bucket Policy',
    routePattern: '/api/users',
    method: 'ALL',
    algorithm: 'token-bucket',
    config: {
      algorithm: 'token-bucket',
      capacity: 5,
      refillRatePerSecond: 1,
    },
    enabled: true,
    version: 1,
    isDefault: true,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
  },
  {
    id: 'products-policy',
    name: 'Default Products Sliding Window Policy',
    routePattern: '/api/products',
    method: 'ALL',
    algorithm: 'sliding-window-log',
    config: {
      algorithm: 'sliding-window-log',
      limit: 5,
      windowMs: 60_000,
    },
    enabled: true,
    version: 1,
    isDefault: true,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
  },
];

export function fromRoutePolicy(policy: RouteRateLimitPolicy): DynamicRateLimitPolicy {
  const base = {
    id: policy.id,
    name: policy.id,
    routePattern: policy.prefix,
    method: 'ALL' as const,
    enabled: true,
    version: 1,
    isDefault: true,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
  };

  if (policy.config.algorithm === 'token-bucket') {
    return { ...base, algorithm: 'token-bucket', config: policy.config };
  }
  if (policy.config.algorithm === 'sliding-window-log') {
    return { ...base, algorithm: 'sliding-window-log', config: policy.config };
  }
  return { ...base, algorithm: 'fixed-window', config: policy.config };
}
