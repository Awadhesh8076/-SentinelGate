import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import Fastify, { FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { buildGatewayApp } from '../src/app';
import { GatewayConfig } from '../src/config';
import { isSensitiveRoute } from '../src/rate-limiter/plugin';
import { closeRedisClient, createRedisClient } from '../src/redis/client';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const ADMIN_KEY = 'phase6-test-admin-key';

describe('Phase 6 Fault Tolerance & Recovery Integration', () => {
  const testNamespace = `sentinelgate:test-p6:${randomUUID()}`;
  let userMode: 'ok' | '500' | '400' | 'slow' = 'ok';
  let productMode: 'ok' | '500' | '400' = 'ok';
  let userHits = 0;
  let productHits = 0;
  let userUpstream: FastifyInstance;
  let productUpstream: FastifyInstance;
  let userPort = 0;
  let productPort = 0;
  let redisAvailable = false;
  let redisClient: Redis | undefined;

  function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
    return {
      port: 0,
      host: '127.0.0.1',
      userServiceUrl: `http://127.0.0.1:${userPort}`,
      productServiceUrl: `http://127.0.0.1:${productPort}`,
      upstreamTimeoutMs: 250,
      rateLimitStorage: 'memory',
      redisUrl: REDIS_URL,
      redisConnectTimeoutMs: 400,
      redisCommandTimeoutMs: 400,
      redisKeyPrefix: `${testNamespace}:default`,
      redisFailureMode: 'closed',
      circuitBreakerEnabled: true,
      circuitBreakerFailureThreshold: 3,
      circuitBreakerResetTimeoutMs: 5000,
      circuitBreakerHalfOpenMaxRequests: 1,
      adminApiKey: ADMIN_KEY,
      adminRateLimit: 100,
      adminRateWindowMs: 60_000,
      ...overrides,
    };
  }

  before(async () => {
    userUpstream = Fastify({ logger: false });
    userUpstream.get('/users', async (_req, reply) => {
      userHits += 1;
      if (userMode === '500') return reply.status(500).send({ error: 'Upstream failure' });
      if (userMode === '400') return reply.status(400).send({ error: 'Bad request' });
      if (userMode === 'slow') {
        await new Promise((r) => setTimeout(r, 600));
        return { users: [] };
      }
      return { users: [{ id: 1 }] };
    });

    productUpstream = Fastify({ logger: false });
    productUpstream.get('/products', async (_req, reply) => {
      productHits += 1;
      if (productMode === '500') return reply.status(500).send({ error: 'Upstream failure' });
      if (productMode === '400') return reply.status(400).send({ error: 'Bad request' });
      return { products: [{ id: 1 }] };
    });

    await userUpstream.listen({ port: 0, host: '127.0.0.1' });
    await productUpstream.listen({ port: 0, host: '127.0.0.1' });
    userPort = (userUpstream.server.address() as { port: number }).port;
    productPort = (productUpstream.server.address() as { port: number }).port;

    const probe = createRedisClient({
      url: REDIS_URL,
      connectTimeoutMs: 1000,
      commandTimeoutMs: 1000,
      onError: () => {},
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), 1500);
        probe.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
        probe.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await probe.ping();
      redisClient = probe;
      redisAvailable = true;
    } catch {
      await closeRedisClient(probe);
      redisAvailable = false;
    }
  });

  after(async () => {
    if (redisClient) {
      const keys = await redisClient.keys(`${testNamespace}:*`);
      if (keys.length > 0) await redisClient.del(...keys);
      await closeRedisClient(redisClient);
    }
    await userUpstream.close();
    await productUpstream.close();
  });

  it('isolates circuit breakers per service, ignores 4xx, handles timeouts (504), and exposes /admin/circuit-breakers', async () => {
    userMode = 'ok';
    productMode = '400';

    const gw = await buildGatewayApp({
      config: makeConfig({
        policies: undefined,
      }),
      policies: [
        {
          id: 'users-high',
          prefix: '/api/users',
          config: { algorithm: 'fixed-window', limit: 100, windowMs: 60_000 },
        },
        {
          id: 'products-high',
          prefix: '/api/products',
          config: { algorithm: 'fixed-window', limit: 100, windowMs: 60_000 },
        },
      ],
      logger: false,
      cleanupIntervalMs: 0,
    });

    try {
      // 1. 4xx on product-service must NOT open circuit
      for (let i = 0; i < 4; i++) {
        const r = await gw.inject({ method: 'GET', url: '/api/products' });
        assert.equal(r.statusCode, 400);
      }
      productMode = 'ok';
      assert.equal((await gw.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);

      // 2. 2x 500 + 1x timeout (504) on user-service opens ONLY user-service circuit
      userMode = '500';
      assert.equal((await gw.inject({ method: 'GET', url: '/api/users' })).statusCode, 500);
      assert.equal((await gw.inject({ method: 'GET', url: '/api/users' })).statusCode, 500);

      userMode = 'slow';
      const timeoutRes = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(timeoutRes.statusCode, 504);

      // Next request to user-service is rejected immediately with 503 + Retry-After (does NOT hit upstream)
      const hitsBeforeOpen = userHits;
      const openRes = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(openRes.statusCode, 503);
      assert.ok(Number(openRes.headers['retry-after']) >= 1);
      assert.equal(userHits, hitsBeforeOpen);

      // Product-service remains healthy and unaffected!
      assert.equal((await gw.inject({ method: 'GET', url: '/api/products' })).statusCode, 200);

      // 3. Monitoring endpoint requires admin key and returns instance-local snapshots
      const unauth = await gw.inject({ method: 'GET', url: '/admin/circuit-breakers' });
      assert.equal(unauth.statusCode, 401);

      const mon = await gw.inject({
        method: 'GET',
        url: '/admin/circuit-breakers',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(mon.statusCode, 200);
      const body = mon.json();
      assert.equal(body.scope, 'current-gateway-instance');
      const userSnap = body.circuitBreakers.find((b: any) => b.serviceName === 'user-service');
      const prodSnap = body.circuitBreakers.find((b: any) => b.serviceName === 'product-service');
      assert.equal(userSnap.state, 'OPEN');
      assert.equal(userSnap.totalRejectedRequests, 1);
      assert.equal(prodSnap.state, 'CLOSED');
    } finally {
      userMode = 'ok';
      productMode = 'ok';
      await gw.close();
    }
  });

  it('enforces Redis fail-closed vs fail-open, keeps sensitive routes & admin secure, and keeps circuit breaker active', async () => {
    userMode = 'ok';
    assert.equal(isSensitiveRoute('/api/auth/login'), true);
    assert.equal(isSensitiveRoute('/api/payments/charge'), true);
    assert.equal(isSensitiveRoute('/api/users'), false);

    // 1. Fail-closed when Redis is unreachable
    const closedGw = await buildGatewayApp({
      config: makeConfig({
        rateLimitStorage: 'redis',
        redisUrl: 'redis://127.0.0.1:6399',
        redisFailureMode: 'closed',
      }),
      logger: false,
    });
    try {
      const r = await closedGw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(r.statusCode, 503);
    } finally {
      await closedGw.close();
    }

    // 2. Fail-open when Redis is unreachable: eligible routes proceed with degraded headers,
    //    admin remains secured/503, and circuit breaker still protects upstream!
    const openGw = await buildGatewayApp({
      config: makeConfig({
        rateLimitStorage: 'redis',
        redisUrl: 'redis://127.0.0.1:6399',
        redisFailureMode: 'open',
        circuitBreakerFailureThreshold: 2,
      }),
      logger: false,
    });
    try {
      const okRes = await openGw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(okRes.statusCode, 200);
      assert.equal(okRes.headers['x-ratelimit-degraded'], 'true');
      assert.equal(okRes.headers['x-ratelimit-mode'], 'fail-open');
      assert.equal(okRes.headers['x-ratelimit-remaining'], undefined);

      // Admin APIs still require auth (401) and fail-closed on Redis (503) even in fail-open mode
      const adminNoKey = await openGw.inject({ method: 'GET', url: '/admin/policies' });
      assert.equal(adminNoKey.statusCode, 401);
      const adminWithKey = await openGw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(adminWithKey.statusCode, 503);

      // Circuit breaker remains active during fail-open!
      userMode = '500';
      assert.equal((await openGw.inject({ method: 'GET', url: '/api/users' })).statusCode, 500);
      assert.equal((await openGw.inject({ method: 'GET', url: '/api/users' })).statusCode, 500);
      assert.equal((await openGw.inject({ method: 'GET', url: '/api/users' })).statusCode, 503);
    } finally {
      userMode = 'ok';
      await openGw.close();
    }
  });

  it('automatically recovers distributed rate limiting when Redis comes back online', async (t) => {
    if (!redisAvailable) {
      t.skip('Redis is not available');
      return;
    }

    userMode = 'ok';
    const sockets = new Set<net.Socket>();
    const createRedisTunnel = (port: number) =>
      new Promise<net.Server>((resolve) => {
        const srv = net.createServer((clientSock) => {
          const upstreamSock = net.connect(6379, '127.0.0.1');
          sockets.add(clientSock);
          sockets.add(upstreamSock);
          clientSock.pipe(upstreamSock);
          upstreamSock.pipe(clientSock);
          const cleanup = () => {
            clientSock.destroy();
            upstreamSock.destroy();
          };
          clientSock.on('error', cleanup);
          upstreamSock.on('error', cleanup);
        });
        srv.listen(port, '127.0.0.1', () => resolve(srv));
      });

    let tunnel = await createRedisTunnel(0);
    const tunnelPort = (tunnel.address() as net.AddressInfo).port;

    const gw = await buildGatewayApp({
      config: makeConfig({
        rateLimitStorage: 'redis',
        redisUrl: `redis://127.0.0.1:${tunnelPort}`,
        redisKeyPrefix: `${testNamespace}:recovery`,
        redisFailureMode: 'open',
      }),
      logger: false,
    });

    try {
      // 1. Normal Redis rate limiting works
      const r1 = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(r1.statusCode, 200);
      assert.equal(r1.headers['x-ratelimit-limit'], '5');

      // 2. Simulate Redis outage by tearing down tunnel
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => tunnel.close(() => resolve()));

      const degraded = await gw.inject({ method: 'GET', url: '/api/users' });
      assert.equal(degraded.statusCode, 200);
      assert.equal(degraded.headers['x-ratelimit-degraded'], 'true');

      // 3. Bring Redis tunnel back up on the same port and allow ioredis to reconnect
      tunnel = await createRedisTunnel(tunnelPort);
      let recovered = false;
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 200));
        const res = await gw.inject({ method: 'GET', url: '/api/users' });
        if (res.headers['x-ratelimit-limit'] === '5') {
          recovered = true;
          break;
        }
      }
      assert.equal(recovered, true);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => tunnel.close(() => resolve()));
      await gw.close();
    }
  });
});
