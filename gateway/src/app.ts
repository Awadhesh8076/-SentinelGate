import Fastify, { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { GatewayConfig } from './config';
import { registerProxyRoutes } from './proxy';
import { routePolicies } from './rate-limiter/policies';
import { registerRateLimiter } from './rate-limiter/plugin';
import { Clock, RouteRateLimitPolicy } from './rate-limiter/types';
import { closeRedisClient, createRedisClient } from './redis/client';

export interface BuildGatewayAppOptions {
  config: GatewayConfig;
  policies?: RouteRateLimitPolicy[];
  clock?: Clock;
  logger?: boolean;
  cleanupIntervalMs?: number;
  redisClient?: Redis;
}

export async function buildGatewayApp(
  options: BuildGatewayAppOptions,
): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? true,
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

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'api-gateway',
      rateLimitStorage: storage,
      timestamp: new Date().toISOString(),
      upstreams: {
        userService: options.config.userServiceUrl,
        productService: options.config.productServiceUrl,
      },
    };
  });

  await registerRateLimiter(app, {
    policies: options.policies ?? routePolicies,
    storage,
    redis,
    redisKeyPrefix: options.config.redisKeyPrefix,
    clock: options.clock,
    cleanupIntervalMs: options.cleanupIntervalMs,
  });

  await registerProxyRoutes(app, options.config);

  return app;
}
