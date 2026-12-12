import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify, { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { buildGatewayApp } from '../src/app';
import { GatewayConfig } from '../src/config';
import { RedisFixedWindowRateLimiter } from '../src/rate-limiter/redis/redis-fixed-window';
import { RedisSlidingWindowLogRateLimiter } from '../src/rate-limiter/redis/redis-sliding-window-log';
import { RedisTokenBucketRateLimiter } from '../src/rate-limiter/redis/redis-token-bucket';
import { closeRedisClient, createRedisClient } from '../src/redis/client';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

describe('Redis Distributed Rate Limiting Integration', () => {
  const testNamespace = `sentinelgate:test:${randomUUID()}`;
  let redis: Redis;
  let userUpstream: FastifyInstance;
  let productUpstream: FastifyInstance;
  let userPort = 0;
  let productPort = 0;
  let userHits = 0;
  let productHits = 0;

  function makeGatewayConfig(keyPrefix: string, redisUrl = REDIS_URL): GatewayConfig {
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
    };
  }

  before(async () => {
    redis = createRedisClient({ url: REDIS_URL, connectTimeoutMs: 2000, commandTimeoutMs: 1000 });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Redis ready timeout')), 3000);
      redis.once('ready', () => {
        clearTimeout(timer);
        resolve();
      });
      redis.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await redis.ping();

    userUpstream = Fastify({ logger: false });
    userUpstream.get('/users', async () => {
      userHits += 1;
      return { users: [{ id: 1, name: 'Alice' }] };
    });

    productUpstream = Fastify({ logger: false });
    productUpstream.get('/products', async () => {
      productHits += 1;
      return { products: [{ id: 1, name: 'Keyboard' }] };
    });

    await userUpstream.listen({ port: 0, host: '127.0.0.1' });
    await productUpstream.listen({ port: 0, host: '127.0.0.1' });

    userPort = (userUpstream.server.address() as { port: number }).port;
    productPort = (productUpstream.server.address() as { port: number }).port;
  });

  after(async () => {
    const keys = await redis.keys(`${testNamespace}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await closeRedisClient(redis);
    await userUpstream.close();
    await productUpstream.close();
  });

  it('shares Sliding Window Log state across 3 independent gateway instances', async () => {
    const keyPrefix = `${testNamespace}:shared-3gw`;
    const gw1 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });
    const gw2 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });
    const gw3 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });

    const startHits = productHits;

    try {
      // Send 5 requests spread across 3 gateways (2 + 2 + 1)
      const r1 = await gw1.inject({ method: 'GET', url: '/api/products' });
      const r2 = await gw1.inject({ method: 'GET', url: '/api/products' });
      const r3 = await gw2.inject({ method: 'GET', url: '/api/products' });
      const r4 = await gw2.inject({ method: 'GET', url: '/api/products' });
      const r5 = await gw3.inject({ method: 'GET', url: '/api/products' });

      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);
      assert.equal(r3.statusCode, 200);
      assert.equal(r4.statusCode, 200);
      assert.equal(r5.statusCode, 200);
      assert.equal(r5.headers['x-ratelimit-remaining'], '0');

      // 6th request to any gateway must be blocked with 429
      const blockedOnGw1 = await gw1.inject({ method: 'GET', url: '/api/products' });
      const blockedOnGw2 = await gw2.inject({ method: 'GET', url: '/api/products' });
      const blockedOnGw3 = await gw3.inject({ method: 'GET', url: '/api/products' });

      assert.equal(blockedOnGw1.statusCode, 429);
      assert.equal(blockedOnGw2.statusCode, 429);
      assert.equal(blockedOnGw3.statusCode, 429);
      assert.equal(productHits - startHits, 5);
    } finally {
      await gw1.close();
      await gw2.close();
      await gw3.close();
    }
  });

  it('enforces atomic Lua execution under concurrent requests across gateways', async () => {
    const keyPrefix = `${testNamespace}:concurrent`;
    const gw1 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });
    const gw2 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });
    const gw3 = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });

    const startHits = userHits;

    try {
      const requests = [
        ...Array.from({ length: 5 }, () => gw1.inject({ method: 'GET', url: '/api/users' })),
        ...Array.from({ length: 5 }, () => gw2.inject({ method: 'GET', url: '/api/users' })),
        ...Array.from({ length: 5 }, () => gw3.inject({ method: 'GET', url: '/api/users' })),
      ];

      const responses = await Promise.all(requests);
      const allowedCount = responses.filter((r) => r.statusCode === 200).length;
      const blockedCount = responses.filter((r) => r.statusCode === 429).length;

      assert.equal(allowedCount, 5);
      assert.equal(blockedCount, 10);
      assert.equal(userHits - startHits, 5);
    } finally {
      await gw1.close();
      await gw2.close();
      await gw3.close();
    }
  });

  it('preserves rate-limit state across gateway restarts while Redis stays running', async () => {
    const keyPrefix = `${testNamespace}:restart`;
    const gwA = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });

    for (let i = 0; i < 3; i++) {
      const res = await gwA.inject({ method: 'GET', url: '/api/products' });
      assert.equal(res.statusCode, 200);
    }
    await gwA.close();

    // Start a fresh gateway instance against the same Redis
    const gwB = await buildGatewayApp({ config: makeGatewayConfig(keyPrefix), logger: false });
    try {
      const r4 = await gwB.inject({ method: 'GET', url: '/api/products' });
      const r5 = await gwB.inject({ method: 'GET', url: '/api/products' });
      const r6 = await gwB.inject({ method: 'GET', url: '/api/products' });

      assert.equal(r4.statusCode, 200);
      assert.equal(r4.headers['x-ratelimit-remaining'], '1');
      assert.equal(r5.statusCode, 200);
      assert.equal(r5.headers['x-ratelimit-remaining'], '0');
      assert.equal(r6.statusCode, 429);
    } finally {
      await gwB.close();
    }
  });

  it('returns controlled HTTP 503 when Redis is unavailable', async () => {
    const keyPrefix = `${testNamespace}:down`;
    const badRedisUrl = 'redis://127.0.0.1:6399';
    const gw = await buildGatewayApp({
      config: makeGatewayConfig(keyPrefix, badRedisUrl),
      logger: false,
    });

    const startHits = userHits;
    try {
      const res = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.json(), {
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Rate limiting service is temporarily unavailable.',
      });
      assert.equal(userHits, startHits);
    } finally {
      await gw.close();
    }
  });

  it('refills tokens accurately and sets TTL in RedisTokenBucketRateLimiter', async () => {
    const keyPrefix = `${testNamespace}:tb`;
    const limiter = new RedisTokenBucketRateLimiter({
      redis,
      keyPrefix,
      capacity: 3,
      refillRatePerSecond: 2, // 1 token per 500ms
      ttlSeconds: 2,
    });

    assert.equal((await limiter.consume('client-1')).remaining, 2);
    assert.equal((await limiter.consume('client-1')).remaining, 1);
    assert.equal((await limiter.consume('client-1')).remaining, 0);
    assert.equal((await limiter.consume('client-1')).allowed, false);

    // Wait 600ms -> at least 1 token refilled
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterRefill = await limiter.consume('client-1');
    assert.equal(afterRefill.allowed, true);

    const ttl = await redis.ttl(`${keyPrefix}:client-1`);
    assert.ok(ttl > 0 && ttl <= 2);
  });

  it('stores unique sorted-set members for simultaneous requests and expires windows', async () => {
    const keyPrefix = `${testNamespace}:swl`;
    const limiter = new RedisSlidingWindowLogRateLimiter({
      redis,
      keyPrefix,
      limit: 3,
      windowMs: 1000,
      ttlSeconds: 1,
    });

    // Simultaneous requests in the same millisecond must not collide
    const batch = await Promise.all([
      limiter.consume('client-1'),
      limiter.consume('client-1'),
      limiter.consume('client-1'),
    ]);
    assert.equal(batch.filter((r) => r.allowed).length, 3);
    assert.equal(await redis.zcard(`${keyPrefix}:client-1`), 3);

    // 4th request is blocked
    assert.equal((await limiter.consume('client-1')).allowed, false);

    // Independent client is unaffected
    assert.equal((await limiter.consume('client-2')).allowed, true);

    // Wait for sliding window + TTL expiration
    await new Promise((resolve) => setTimeout(resolve, 1150));
    assert.equal(await redis.exists(`${keyPrefix}:client-1`), 0);
    assert.equal((await limiter.consume('client-1')).allowed, true);
  });

  it('enforces distributed Fixed Window boundaries in RedisFixedWindowRateLimiter', async () => {
    const keyPrefix = `${testNamespace}:fw`;
    const limiter = new RedisFixedWindowRateLimiter({
      redis,
      keyPrefix,
      limit: 2,
      windowMs: 1000,
      ttlSeconds: 2,
    });

    assert.equal((await limiter.consume('client-1')).allowed, true);
    assert.equal((await limiter.consume('client-1')).allowed, true);
    assert.equal((await limiter.consume('client-1')).allowed, false);

    // Independent policy/key prefix is unaffected
    const otherLimiter = new RedisFixedWindowRateLimiter({
      redis,
      keyPrefix: `${testNamespace}:fw-other`,
      limit: 2,
      windowMs: 1000,
    });
    assert.equal((await otherLimiter.consume('client-1')).allowed, true);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await limiter.consume('client-1')).allowed, true);
  });
});
