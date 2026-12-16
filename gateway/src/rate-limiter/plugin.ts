import { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { RateLimitStorageMode, RedisFailureMode } from '../config';
import { matchPolicy } from '../policies/matcher';
import { PolicyRepository } from '../policies/repository';
import { DynamicRateLimitPolicy } from '../policies/types';
import { isRedisBackendError } from '../redis/errors';
import { createPolicyRateLimiter } from './factory';
import { Clock, RateLimiter, RateLimitResult } from './types';

const SENSITIVE_ROUTE_PREFIXES = [
  '/api/auth',
  '/api/payments',
  '/api/billing',
  '/api/admin',
];

export function isSensitiveRoute(path: string): boolean {
  return SENSITIVE_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export interface RateLimiterPluginOptions {
  repository: PolicyRepository;
  initialPolicies?: DynamicRateLimitPolicy[];
  defaultsInitialized?: boolean;
  storage?: RateLimitStorageMode;
  redisFailureMode?: RedisFailureMode;
  redis?: Redis;
  redisKeyPrefix?: string;
  clock?: Clock;
  cleanupIntervalMs?: number;
}

function getConfigSignature(policy: DynamicRateLimitPolicy): string {
  return JSON.stringify(policy.config);
}

export async function registerRateLimiter(
  app: FastifyInstance,
  options: RateLimiterPluginOptions,
): Promise<void> {
  const storage: RateLimitStorageMode = options.storage ?? 'memory';
  const redisFailureMode: RedisFailureMode = options.redisFailureMode ?? 'closed';
  let defaultsSeeded = options.defaultsInitialized ?? true;
  const memoryLimiters = new Map<string, { limiter: RateLimiter; signature: string }>();

  const cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
  const cleanupTimer =
    storage === 'memory' && cleanupIntervalMs > 0
      ? setInterval(() => {
          for (const entry of memoryLimiters.values()) {
            entry.limiter.cleanup?.();
          }
        }, cleanupIntervalMs)
      : undefined;

  cleanupTimer?.unref();

  app.addHook('onClose', async () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
    }
  });

  function getLimiterForPolicy(policy: DynamicRateLimitPolicy): RateLimiter {
    if (storage === 'redis') {
      // Redis limiters are stateless wrappers; key omits version so limit edits preserve counters.
      return createPolicyRateLimiter(
        { id: policy.id, prefix: policy.routePattern, config: policy.config },
        {
          storage: 'redis',
          redis: options.redis,
          redisKeyPrefix: options.redisKeyPrefix,
        },
      );
    }

    const key = `${policy.id}:${policy.algorithm}`;
    const signature = getConfigSignature(policy);
    const existing = memoryLimiters.get(key);
    if (existing && existing.signature === signature) {
      return existing.limiter;
    }

    const limiter = createPolicyRateLimiter(
      { id: policy.id, prefix: policy.routePattern, config: policy.config },
      { storage: 'memory', clock: options.clock },
    );
    memoryLimiters.set(key, { limiter, signature });
    return limiter;
  }

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];

    if (path === '/health' || path === '/admin' || path.startsWith('/admin/')) {
      return;
    }

    let result: RateLimitResult | undefined;

    try {
      // If Redis was down at startup, lazily seed defaults once Redis recovers
      if (!defaultsSeeded && options.initialPolicies) {
        await options.repository.initDefaults(options.initialPolicies);
        defaultsSeeded = true;
      }

      const policies = await options.repository.list();
      const matched = matchPolicy(path, request.method, policies);
      if (!matched) {
        return;
      }

      // request.ip uses the socket remoteAddress (trustProxy is false by default),
      // so client-supplied X-Forwarded-For headers are not blindly trusted.
      const clientKey =
        storage === 'redis'
          ? request.ip
          : `${matched.id}:${matched.algorithm}:${request.ip}`;

      const limiter = getLimiterForPolicy(matched);
      result = await limiter.consume(clientKey);
    } catch (err) {
      if (
        storage === 'redis' &&
        redisFailureMode === 'open' &&
        isRedisBackendError(err) &&
        !isSensitiveRoute(path)
      ) {
        request.log.warn(
          { err, path, mode: 'fail-open' },
          'Redis unavailable; bypassing rate limit in degraded fail-open mode',
        );
        reply.header('X-RateLimit-Degraded', 'true');
        reply.header('X-RateLimit-Mode', 'fail-open');
        return;
      }

      if (!isRedisBackendError(err)) {
        throw err;
      }

      request.log.error(
        { err, path, mode: redisFailureMode },
        'Rate limiter backend unavailable; failing closed with 503',
      );
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Rate limiting service is temporarily unavailable.',
      });
    }

    reply.header('X-RateLimit-Limit', String(result.limit));
    reply.header('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      reply.header('Retry-After', String(result.retryAfterSeconds));
      return reply.status(429).send({
        statusCode: 429,
        error: 'Too Many Requests',
        message: 'Rate limit exceeded. Please try again later.',
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }
  });
}
