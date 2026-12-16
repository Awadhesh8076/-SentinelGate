export type RateLimitStorageMode = 'redis' | 'memory';
export type RedisFailureMode = 'closed' | 'open';

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}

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
  redisFailureMode?: RedisFailureMode;
  circuitBreakerEnabled?: boolean;
  circuitBreakerFailureThreshold?: number;
  circuitBreakerResetTimeoutMs?: number;
  circuitBreakerHalfOpenMaxRequests?: number;
  adminApiKey?: string;
  adminRateLimit?: number;
  adminRateWindowMs?: number;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigValidationError(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseBoolean(
  raw: string | undefined,
  fallback: boolean,
  name: string,
): boolean {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new ConfigValidationError(`${name} must be "true" or "false"`);
}

function parseRedisFailureMode(raw: string | undefined): RedisFailureMode {
  if (raw === undefined || raw.trim() === '') {
    return 'closed';
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'closed' || normalized === 'open') {
    return normalized;
  }
  throw new ConfigValidationError('REDIS_FAILURE_MODE must be "closed" or "open"');
}

function parseRateLimitStorage(raw: string | undefined): RateLimitStorageMode {
  if (raw === undefined || raw.trim() === '') {
    return 'redis';
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'redis' || normalized === 'memory') {
    return normalized;
  }
  throw new ConfigValidationError('RATE_LIMIT_STORAGE must be "redis" or "memory"');
}

export function loadConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): GatewayConfig {
  return {
    port: parsePositiveInt(env.PORT, 3000, 'PORT'),
    host: env.HOST?.trim() || '0.0.0.0',
    userServiceUrl: env.USER_SERVICE_URL?.trim() || 'http://localhost:3001',
    productServiceUrl: env.PRODUCT_SERVICE_URL?.trim() || 'http://localhost:3002',
    upstreamTimeoutMs: parsePositiveInt(env.UPSTREAM_TIMEOUT_MS, 5000, 'UPSTREAM_TIMEOUT_MS'),
    rateLimitStorage: parseRateLimitStorage(env.RATE_LIMIT_STORAGE),
    redisUrl: env.REDIS_URL?.trim() || 'redis://127.0.0.1:6379',
    redisConnectTimeoutMs: parsePositiveInt(
      env.REDIS_CONNECT_TIMEOUT_MS,
      2000,
      'REDIS_CONNECT_TIMEOUT_MS',
    ),
    redisCommandTimeoutMs: parsePositiveInt(
      env.REDIS_COMMAND_TIMEOUT_MS,
      1000,
      'REDIS_COMMAND_TIMEOUT_MS',
    ),
    redisKeyPrefix: env.REDIS_KEY_PREFIX?.trim() || 'sentinelgate:rl',
    redisFailureMode: parseRedisFailureMode(env.REDIS_FAILURE_MODE),
    circuitBreakerEnabled: parseBoolean(
      env.CIRCUIT_BREAKER_ENABLED,
      true,
      'CIRCUIT_BREAKER_ENABLED',
    ),
    circuitBreakerFailureThreshold: parsePositiveInt(
      env.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      5,
      'CIRCUIT_BREAKER_FAILURE_THRESHOLD',
    ),
    circuitBreakerResetTimeoutMs: parsePositiveInt(
      env.CIRCUIT_BREAKER_RESET_TIMEOUT_MS,
      30_000,
      'CIRCUIT_BREAKER_RESET_TIMEOUT_MS',
    ),
    circuitBreakerHalfOpenMaxRequests: parsePositiveInt(
      env.CIRCUIT_BREAKER_HALF_OPEN_MAX_REQUESTS,
      1,
      'CIRCUIT_BREAKER_HALF_OPEN_MAX_REQUESTS',
    ),
    adminApiKey: env.ADMIN_API_KEY?.trim() || undefined,
    adminRateLimit: parsePositiveInt(env.ADMIN_RATE_LIMIT, 30, 'ADMIN_RATE_LIMIT'),
    adminRateWindowMs: parsePositiveInt(
      env.ADMIN_RATE_WINDOW_MS,
      60_000,
      'ADMIN_RATE_WINDOW_MS',
    ),
  };
}

export const config: GatewayConfig = loadConfigFromEnv();
