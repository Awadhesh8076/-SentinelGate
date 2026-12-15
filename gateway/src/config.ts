export type RateLimitStorageMode = 'redis' | 'memory';

export interface GatewayConfig {
  port: number;
  host: string;
  userServiceUrl: string;
  productServiceUrl: string;
  upstreamTimeoutMs: number;
  rateLimitStorage: RateLimitStorageMode;
  redisUrl: string;
  redisConnectTimeoutMs: number;
  redisCommandTimeoutMs: number;
  redisKeyPrefix: string;
  adminApiKey?: string;
  adminRateLimit?: number;
  adminRateWindowMs?: number;
}

export const config: GatewayConfig = {
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '0.0.0.0',
  userServiceUrl: process.env.USER_SERVICE_URL || 'http://localhost:3001',
  productServiceUrl: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3002',
  upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS) || 5000,
  rateLimitStorage: process.env.RATE_LIMIT_STORAGE === 'memory' ? 'memory' : 'redis',
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  redisConnectTimeoutMs: Number(process.env.REDIS_CONNECT_TIMEOUT_MS) || 2000,
  redisCommandTimeoutMs: Number(process.env.REDIS_COMMAND_TIMEOUT_MS) || 1000,
  redisKeyPrefix: process.env.REDIS_KEY_PREFIX || 'sentinelgate:rl',
  adminApiKey: process.env.ADMIN_API_KEY?.trim() || undefined,
  adminRateLimit: Number(process.env.ADMIN_RATE_LIMIT) || 30,
  adminRateWindowMs: Number(process.env.ADMIN_RATE_WINDOW_MS) || 60_000,
};
