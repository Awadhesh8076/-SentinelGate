import { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { RateLimitStorageMode } from '../config';
import { createPolicyRateLimiter } from './factory';
import { Clock, RateLimiter, RateLimitResult, RouteRateLimitPolicy } from './types';

export interface RateLimiterPluginOptions {
  policies: RouteRateLimitPolicy[];
  storage?: RateLimitStorageMode;
  redis?: Redis;
  redisKeyPrefix?: string;
  clock?: Clock;
  cleanupIntervalMs?: number;
}

interface ActivePolicy {
  policy: RouteRateLimitPolicy;
  limiter: RateLimiter;
}

function findMatchingPolicy(
  path: string,
  activePolicies: ActivePolicy[],
): ActivePolicy | undefined {
  return activePolicies.find(
    ({ policy }) => path === policy.prefix || path.startsWith(`${policy.prefix}/`),
  );
}

export async function registerRateLimiter(
  app: FastifyInstance,
  options: RateLimiterPluginOptions,
): Promise<void> {
  const storage: RateLimitStorageMode = options.storage ?? 'memory';

  const activePolicies: ActivePolicy[] = options.policies.map((policy) => ({
    policy,
    limiter: createPolicyRateLimiter(policy, {
      storage,
      redis: options.redis,
      redisKeyPrefix: options.redisKeyPrefix,
      clock: options.clock,
    }),
  }));

  const cleanupIntervalMs = options.cleanupIntervalMs ?? 60_000;
  const cleanupTimer =
    storage === 'memory' && cleanupIntervalMs > 0
      ? setInterval(() => {
          for (const { limiter } of activePolicies) {
            limiter.cleanup?.();
          }
        }, cleanupIntervalMs)
      : undefined;

  cleanupTimer?.unref();

  app.addHook('onClose', async () => {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
    }
  });

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];

    if (path === '/health') {
      return;
    }

    const matched = findMatchingPolicy(path, activePolicies);
    if (!matched) {
      return;
    }

    // request.ip uses the socket remoteAddress (trustProxy is false by default),
    // so client-supplied X-Forwarded-For headers are not blindly trusted.
    const clientKey =
      storage === 'redis' ? request.ip : `${matched.policy.id}:${request.ip}`;

    let result: RateLimitResult;
    try {
      result = await matched.limiter.consume(clientKey);
    } catch (err) {
      request.log.error(
        { err, policyId: matched.policy.id },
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
