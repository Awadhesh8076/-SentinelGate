import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import { buildGatewayApp } from '../src/app';

describe('Gateway Rate Limiting Integration', () => {
  let userUpstream: FastifyInstance;
  let productUpstream: FastifyInstance;
  let gateway: FastifyInstance;
  let userHits = 0;
  let productHits = 0;
  let now = 2_000_000;

  before(async () => {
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

    const userPort = (userUpstream.server.address() as { port: number }).port;
    const productPort = (productUpstream.server.address() as { port: number }).port;

    gateway = await buildGatewayApp({
      config: {
        port: 0,
        host: '127.0.0.1',
        userServiceUrl: `http://127.0.0.1:${userPort}`,
        productServiceUrl: `http://127.0.0.1:${productPort}`,
        upstreamTimeoutMs: 5000,
        rateLimitStorage: 'memory',
        redisUrl: 'redis://127.0.0.1:6379',
        redisConnectTimeoutMs: 2000,
        redisCommandTimeoutMs: 1000,
        redisKeyPrefix: 'sentinelgate:test',
      },
      clock: () => now,
      logger: false,
      cleanupIntervalMs: 0,
    });
  });

  after(async () => {
    await gateway.close();
    await userUpstream.close();
    await productUpstream.close();
  });

  it('excludes /health from rate limiting', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await gateway.inject({ method: 'GET', url: '/health' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-ratelimit-limit'], undefined);
    }
  });

  it('enforces Token Bucket on /api/users and blocks excess before reaching upstream', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await gateway.inject({ method: 'GET', url: '/api/users' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-ratelimit-limit'], '5');
      assert.equal(res.headers['x-ratelimit-remaining'], String(4 - i));
    }
    assert.equal(userHits, 5);

    // 6th request (even with spoofed X-Forwarded-For) must be blocked with 429
    const blocked = await gateway.inject({
      method: 'GET',
      url: '/api/users',
      headers: { 'x-forwarded-for': '203.0.113.99' },
    });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['x-ratelimit-limit'], '5');
    assert.equal(blocked.headers['x-ratelimit-remaining'], '0');
    assert.equal(blocked.headers['retry-after'], '1');
    assert.deepEqual(blocked.json(), {
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Rate limit exceeded. Please try again later.',
      retryAfterSeconds: 1,
    });
    assert.equal(userHits, 5);

    // Advance controllable clock by 1 second -> 1 token refills
    now += 1000;
    const afterRefill = await gateway.inject({ method: 'GET', url: '/api/users' });
    assert.equal(afterRefill.statusCode, 200);
    assert.equal(userHits, 6);
  });

  it('maintains independent Sliding Window Log state on /api/products', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await gateway.inject({ method: 'GET', url: '/api/products' });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['x-ratelimit-limit'], '5');
      assert.equal(res.headers['x-ratelimit-remaining'], String(4 - i));
    }
    assert.equal(productHits, 5);

    const blocked = await gateway.inject({ method: 'GET', url: '/api/products' });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['x-ratelimit-limit'], '5');
    assert.equal(blocked.headers['x-ratelimit-remaining'], '0');
    assert.equal(blocked.headers['retry-after'], '60');
    assert.equal(productHits, 5);
  });
});
