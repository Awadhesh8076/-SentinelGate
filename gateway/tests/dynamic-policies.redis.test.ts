import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify, { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { buildGatewayApp } from '../src/app';
import { GatewayConfig } from '../src/config';
import { closeRedisClient, createRedisClient } from '../src/redis/client';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const ADMIN_KEY = 'test-distributed-admin-key';

describe('Dynamic Policies with Redis Integration', () => {
  const testNamespace = `sentinelgate:test-dyn:${randomUUID()}`;
  let redis: Redis | undefined;
  let redisAvailable = false;
  let userUpstream: FastifyInstance;
  let productUpstream: FastifyInstance;
  let userPort = 0;
  let productPort = 0;

  function makeConfig(keyPrefix: string, redisUrl = REDIS_URL): GatewayConfig {
    return {
      port: 0,
      host: '127.0.0.1',
      userServiceUrl: `http://127.0.0.1:${userPort}`,
      productServiceUrl: `http://127.0.0.1:${productPort}`,
      upstreamTimeoutMs: 5000,
      rateLimitStorage: 'redis',
      redisUrl,
      redisConnectTimeoutMs: 500,
      redisCommandTimeoutMs: 500,
      redisKeyPrefix: keyPrefix,
      adminApiKey: ADMIN_KEY,
      adminRateLimit: 100,
      adminRateWindowMs: 60_000,
    };
  }

  before(async () => {
    const client = createRedisClient({
      url: REDIS_URL,
      connectTimeoutMs: 1500,
      commandTimeoutMs: 1000,
      onError: () => {},
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Redis ready timeout')), 2000);
        client.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
        client.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await client.ping();
      redis = client;
      redisAvailable = true;
    } catch {
      await closeRedisClient(client);
      redisAvailable = false;
    }

    userUpstream = Fastify({ logger: false });
    userUpstream.get('/users', async () => ({ users: [] }));
    productUpstream = Fastify({ logger: false });
    productUpstream.get('/products', async () => ({ products: [] }));

    await userUpstream.listen({ port: 0, host: '127.0.0.1' });
    await productUpstream.listen({ port: 0, host: '127.0.0.1' });

    userPort = (userUpstream.server.address() as { port: number }).port;
    productPort = (productUpstream.server.address() as { port: number }).port;
  });

  after(async () => {
    if (redis) {
      const keys = await redis.keys(`${testNamespace}:*`);
      if (keys.length > 0) {
        await redis.del(...keys);
      }
      await closeRedisClient(redis);
    }
    await userUpstream.close();
    await productUpstream.close();
  });

  it('propagates dynamic limit updates across 3 gateways without restart and preserves counters', async (t) => {
    if (!redisAvailable) {
      t.skip('Redis is not available');
      return;
    }

    const keyPrefix = `${testNamespace}:shared-update`;
    const gw1 = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });
    const gw2 = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });
    const gw3 = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });

    try {
      // Initially products-policy has limit 5: consume 3 across gw1, gw2, gw3
      assert.equal((await gw1.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);
      assert.equal((await gw2.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);
      const r3 = await gw3.inject({ method: 'GET', url: '/api/products' });
      assert.equal(r3.statusCode, 200);
      assert.equal(r3.headers['x-ratelimit-remaining'], '2');

      // Admin lowers limit from 5 to 2 via gw1 (existing count = 3 >= 2, so next request blocks!)
      const patch1 = await gw1.inject({
        method: 'PATCH',
        url: '/admin/policies/products-policy',
        headers: { 'x-admin-api-key': ADMIN_KEY },
        payload: { limit: 2 },
      });
      assert.equal(patch1.statusCode, 200);
      assert.equal(patch1.json().policy.version, 2);

      // All 3 gateways immediately enforce limit 2 without restarting
      assert.equal((await gw2.inject({ method: 'GET', url: '/api/products' })).statusCode, 429);
      assert.equal((await gw3.inject({ method: 'GET', url: '/api/products' })).statusCode, 429);

      // Admin raises limit to 4 -> existing count is still 3 (not reset!), so 1 more succeeds
      const patch2 = await gw1.inject({
        method: 'PATCH',
        url: '/admin/policies/products-policy',
        headers: { 'x-admin-api-key': ADMIN_KEY },
        payload: { limit: 4 },
      });
      assert.equal(patch2.statusCode, 200);

      const r4 = await gw2.inject({ method: 'GET', url: '/api/products' });
      assert.equal(r4.statusCode, 200);
      assert.equal(r4.headers['x-ratelimit-remaining'], '0');
      assert.equal((await gw3.inject({ method: 'GET', url: '/api/products' })).statusCode, 429);
    } finally {
      await gw1.close();
      await gw2.close();
      await gw3.close();
    }
  });

  it('handles algorithm changes cleanly and persists policies across gateway restarts', async (t) => {
    if (!redisAvailable) {
      t.skip('Redis is not available');
      return;
    }

    const keyPrefix = `${testNamespace}:algo-restart`;
    const gwA = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });

    try {
      // Consume 1 on sliding-window-log
      assert.equal((await gwA.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);

      // Switch products-policy to token-bucket with capacity 2
      const switchRes = await gwA.inject({
        method: 'PATCH',
        url: '/admin/policies/products-policy',
        headers: { 'x-admin-api-key': ADMIN_KEY },
        payload: {
          algorithm: 'token-bucket',
          capacity: 2,
          refillRatePerSecond: 1,
        },
      });
      assert.equal(switchRes.statusCode, 200);
      assert.equal(switchRes.json().policy.algorithm, 'token-bucket');
    } finally {
      await gwA.close();
    }

    // Restart gateway against the same Redis: modified policy must persist (not overwritten by defaults)
    const gwB = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });
    try {
      const getRes = await gwB.inject({
        method: 'GET',
        url: '/admin/policies/products-policy',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(getRes.statusCode, 200);
      assert.equal(getRes.json().policy.algorithm, 'token-bucket');
      assert.equal(getRes.json().policy.config.capacity, 2);

      // Token bucket capacity 2 is enforced cleanly
      assert.equal((await gwB.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);
      assert.equal((await gwB.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);
      assert.equal((await gwB.inject({ method: 'GET', url: '/api/products' })).statusCode, 429);
    } finally {
      await gwB.close();
    }
  });

  it('prevents concurrent admin updates from overwriting each other using expectedVersion', async (t) => {
    if (!redisAvailable) {
      t.skip('Redis is not available');
      return;
    }

    const keyPrefix = `${testNamespace}:concurrent-admin`;
    const gw = await buildGatewayApp({ config: makeConfig(keyPrefix), logger: false });

    try {
      const [u1, u2] = await Promise.all([
        gw.inject({
          method: 'PATCH',
          url: '/admin/policies/products-policy',
          headers: { 'x-admin-api-key': ADMIN_KEY },
          payload: { limit: 10, expectedVersion: 1 },
        }),
        gw.inject({
          method: 'PATCH',
          url: '/admin/policies/products-policy',
          headers: { 'x-admin-api-key': ADMIN_KEY },
          payload: { limit: 20, expectedVersion: 1 },
        }),
      ]);

      const statuses = [u1.statusCode, u2.statusCode].sort();
      assert.deepEqual(statuses, [200, 409]);
    } finally {
      await gw.close();
    }
  });

  it('returns 503 on both protected routes and admin APIs when Redis is unavailable', async () => {
    const keyPrefix = `${testNamespace}:redis-down`;
    const gw = await buildGatewayApp({
      config: makeConfig(keyPrefix, 'redis://127.0.0.1:6399'),
      logger: false,
    });

    try {
      const apiRes = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(apiRes.statusCode, 503);

      const adminRes = await gw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(adminRes.statusCode, 503);
    } finally {
      await gw.close();
    }
  });
});
