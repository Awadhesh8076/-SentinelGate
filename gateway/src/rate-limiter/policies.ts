import { RouteRateLimitPolicy } from './types';

export const routePolicies: RouteRateLimitPolicy[] = [
  {
    id: 'users-policy',
    prefix: '/api/users',
    config: {
      algorithm: 'token-bucket',
      capacity: 5,
      refillRatePerSecond: 1,
    },
  },
  {
    id: 'products-policy',
    prefix: '/api/products',
    config: {
      algorithm: 'sliding-window-log',
      limit: 5,
      windowMs: 60_000,
    },
  },
];
