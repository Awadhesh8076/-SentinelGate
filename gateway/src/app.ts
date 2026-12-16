import Fastify, { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { adminRoutes } from './admin/routes';
import { CircuitBreaker } from './circuit-breaker/circuit-breaker';
import { GatewayConfig } from './config';
import { defaultDynamicPolicies, fromRoutePolicy } from './policies/defaults';
import { InMemoryPolicyRepository } from './policies/memory-repository';
import { RedisPolicyRepository } from './policies/redis-repository';
import { PolicyRepository } from './policies/repository';
import { registerProxyRoutes } from './proxy';
import { FixedWindowRateLimiter } from './rate-limiter/fixed-window';
import { registerRateLimiter } from './rate-limiter/plugin';
import { RedisFixedWindowRateLimiter } from './rate-limiter/redis/redis-fixed-window';
import { Clock, RateLimiter, RouteRateLimitPolicy } from './rate-limiter/types';
import { closeRedisClient, createRedisClient } from './redis/client';

export interface BuildGatewayAppOptions {
  config: GatewayConfig;
  policies?: RouteRateLimitPolicy[];
  clock?: Clock;
  logger?: boolean;
  cleanupIntervalMs?: number;
  redisClient?: Redis;
  policyRepository?: PolicyRepository;
}

export async function buildGatewayApp(
  options: BuildGatewayAppOptions,
): Promise<FastifyInstance> {
  const enableLogger = options.logger ?? true;
  const app = Fastify({
    logger: enableLogger
      ? {
          redact: ['req.headers["x-admin-api-key"]'],
        }
      : false,
    trustProxy: false,
  });

  const storage = options.config.rateLimitStorage;
  let ownedRedisClient: Redis | undefined;
  let redis = options.redisClient;

  if (storage === 'redis' && !redis) {
    ownedRedisClient = createRedisClient({
      url: options.config.redisUrl,
      connectTimeoutMs: options.config.redisConnectTimeoutMs,
      commandTimeoutMs: options.config.redisCommandTimeoutMs,
      onError: (err) => {
        app.log.error({ err }, 'Redis client error');
      },
    });
    redis = ownedRedisClient;
  }

  if (ownedRedisClient) {
    // Wait briefly for the initial TCP handshake (or error if Redis is down)
    // so the very first request doesn't race with initial connection setup.
    await new Promise<void>((resolve) => {
      const done = () => {
        ownedRedisClient.off('ready', done);
        ownedRedisClient.off('error', done);
        resolve();
      };
      ownedRedisClient.once('ready', done);
      ownedRedisClient.once('error', done);
    });

    app.addHook('onClose', async () => {
      await closeRedisClient(ownedRedisClient);
    });
  }

  const repository: PolicyRepository =
    options.policyRepository ??
    (storage === 'redis'
      ? new RedisPolicyRepository(redis!, options.config.redisKeyPrefix)
      : new InMemoryPolicyRepository());

  const initialPolicies = options.policies
    ? options.policies.map(fromRoutePolicy)
    : defaultDynamicPolicies;

  let defaultsInitialized = false;
  try {
    await repository.initDefaults(initialPolicies);
    defaultsInitialized = true;
  } catch (err) {
    app.log.warn(
      { err },
      'Failed to initialize default policies at startup; will retry when Redis is available',
    );
  }

  const adminRateLimit = options.config.adminRateLimit ?? 30;
  const adminRateWindowMs = options.config.adminRateWindowMs ?? 60_000;

  const adminLimiter: RateLimiter =
    storage === 'redis'
      ? new RedisFixedWindowRateLimiter({
          redis: redis!,
          keyPrefix: `${options.config.redisKeyPrefix}:admin:fixed-window`,
          limit: adminRateLimit,
          windowMs: adminRateWindowMs,
        })
      : new FixedWindowRateLimiter({
          limit: adminRateLimit,
          windowMs: adminRateWindowMs,
          clock: options.clock,
        });

  const breakerSettings = {
    enabled: options.config.circuitBreakerEnabled ?? true,
    failureThreshold: options.config.circuitBreakerFailureThreshold ?? 5,
    resetTimeoutMs: options.config.circuitBreakerResetTimeoutMs ?? 30_000,
    halfOpenMaxRequests: options.config.circuitBreakerHalfOpenMaxRequests ?? 1,
    clock: options.clock,
  };

  const userBreaker = new CircuitBreaker({
    serviceName: 'user-service',
    ...breakerSettings,
  });

  const productBreaker = new CircuitBreaker({
    serviceName: 'product-service',
    ...breakerSettings,
  });

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'api-gateway',
      rateLimitStorage: storage,
      redisFailureMode: options.config.redisFailureMode ?? 'closed',
      timestamp: new Date().toISOString(),
      upstreams: {
        userService: options.config.userServiceUrl,
        productService: options.config.productServiceUrl,
      },
    };
  });

  await app.register(adminRoutes, {
    prefix: '/admin',
    repository,
    adminApiKey: options.config.adminApiKey,
    adminLimiter,
    circuitBreakers: [userBreaker, productBreaker],
  });

  await registerRateLimiter(app, {
    repository,
    initialPolicies,
    defaultsInitialized,
    storage,
    redisFailureMode: options.config.redisFailureMode ?? 'closed',
    redis,
    redisKeyPrefix: options.config.redisKeyPrefix,
    clock: options.clock,
    cleanupIntervalMs: options.cleanupIntervalMs,
  });

  await registerProxyRoutes(app, options.config, {
    userService: userBreaker,
    productService: productBreaker,
  });

  return app;
}
