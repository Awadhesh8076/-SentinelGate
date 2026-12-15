import { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { RateLimitStorageMode } from '../config';
import { matchPolicy } from '../policies/matcher';
import { PolicyRepository } from '../policies/repository';
import { DynamicRateLimitPolicy } from '../policies/types';
import { createPolicyRateLimiter } from './factory';
import { Clock, RateLimiter, RateLimitResult } from './types';

export interface RateLimiterPluginOptions {
  repository: PolicyRepository;
  storage?: RateLimitStorageMode;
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

    let policies: DynamicRateLimitPolicy[];
    try {
      policies = await options.repository.list();
    } catch (err) {
      request.log.error(
        { err },
        'Policy repository unavailable; returning 503',
      );
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Rate limiting service is temporarily unavailable.',
      });
    }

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

    let result: RateLimitResult;
    try {
      const limiter = getLimiterForPolicy(matched);
      result = await limiter.consume(clientKey);
    } catch (err) {
      request.log.error(
        { err, policyId: matched.id },
        'Rate limiter backend unavailable; returning 503',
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
