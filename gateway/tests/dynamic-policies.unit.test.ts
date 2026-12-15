import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify, { FastifyInstance } from 'fastify';
import { buildGatewayApp } from '../src/app';
import { GatewayConfig } from '../src/config';
import { defaultDynamicPolicies } from '../src/policies/defaults';
import { matchPolicy } from '../src/policies/matcher';
import { InMemoryPolicyRepository } from '../src/policies/memory-repository';
import { PolicyConflictError } from '../src/policies/repository';
import { DynamicRateLimitPolicy } from '../src/policies/types';
import { buildNewPolicy, PolicyValidationError } from '../src/policies/validation';

describe('Dynamic Policy Validation & Route Precedence', () => {
  it('validates algorithm-specific parameters and rejects incompatible fields', () => {
    assert.throws(
      () =>
        buildNewPolicy({
          name: 'Bad Sliding',
          routePattern: '/api/orders',
          algorithm: 'sliding-window-log',
          capacity: 5,
          refillRatePerSecond: 1,
        }),
      PolicyValidationError,
    );

    assert.throws(
      () =>
        buildNewPolicy({
          name: 'Bad Token Bucket',
          routePattern: '/api/orders',
          algorithm: 'token-bucket',
          limit: 5,
          windowMs: 1000,
        }),
      PolicyValidationError,
    );

    assert.throws(
      () =>
        buildNewPolicy({
          name: 'Reserved Admin',
          routePattern: '/admin/policies',
          algorithm: 'fixed-window',
          limit: 5,
          windowMs: 1000,
        }),
      PolicyValidationError,
    );
  });

  it('selects the most specific enabled policy deterministically', () => {
    const policies: DynamicRateLimitPolicy[] = [
      ...defaultDynamicPolicies,
      buildNewPolicy({
        id: 'users-id-get',
        name: 'Users ID GET',
        routePattern: '/api/users/:id',
        method: 'GET',
        algorithm: 'fixed-window',
        limit: 10,
        windowMs: 60_000,
      }),
      buildNewPolicy({
        id: 'users-special',
        name: 'Users Special',
        routePattern: '/api/users/special',
        method: 'GET',
        algorithm: 'fixed-window',
        limit: 2,
        windowMs: 60_000,
      }),
    ];

    assert.equal(matchPolicy('/api/users/special', 'GET', policies)?.id, 'users-special');
    assert.equal(matchPolicy('/api/users/42', 'GET', policies)?.id, 'users-id-get');
    assert.equal(matchPolicy('/api/users/42', 'POST', policies)?.id, 'users-policy');

    // Disabled specific policy falls back to base policy
    policies[3].enabled = false;
    assert.equal(matchPolicy('/api/users/special', 'GET', policies)?.id, 'users-id-get');
  });

  it('rejects duplicate IDs, conflicting route+method, and stale versions in repository', async () => {
    const repo = new InMemoryPolicyRepository();
    await repo.initDefaults(defaultDynamicPolicies);

    await assert.rejects(
      () =>
        repo.create({
          id: 'users-policy',
          name: 'Duplicate ID',
          routePattern: '/api/other',
          algorithm: 'fixed-window',
          limit: 5,
          windowMs: 1000,
        }),
      PolicyConflictError,
    );

    await assert.rejects(
      () =>
        repo.create({
          name: 'Conflicting Route',
          routePattern: '/api/users',
          method: 'ALL',
          algorithm: 'fixed-window',
          limit: 5,
          windowMs: 1000,
        }),
      PolicyConflictError,
    );

    await assert.rejects(
      () => repo.update('users-policy', { name: 'Stale', expectedVersion: 99 }),
      PolicyConflictError,
    );
  });
});

describe('Admin REST API & Dynamic In-Memory Gateway', () => {
  const ADMIN_KEY = 'test-super-secret-admin-key';
  let userUpstream: FastifyInstance;
  let productUpstream: FastifyInstance;
  let gateway: FastifyInstance;
  let now = 5_000_000;

  function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
    const userPort = (userUpstream.server.address() as { port: number }).port;
    const productPort = (productUpstream.server.address() as { port: number }).port;
    return {
      port: 0,
      host: '127.0.0.1',
      userServiceUrl: `http://127.0.0.1:${userPort}`,
      productServiceUrl: `http://127.0.0.1:${productPort}`,
      upstreamTimeoutMs: 5000,
      rateLimitStorage: 'memory',
      redisUrl: 'redis://127.0.0.1:6379',
      redisConnectTimeoutMs: 500,
      redisCommandTimeoutMs: 500,
      redisKeyPrefix: 'sentinelgate:unit',
      adminApiKey: ADMIN_KEY,
      adminRateLimit: 50,
      adminRateWindowMs: 60_000,
      ...overrides,
    };
  }

  before(async () => {
    userUpstream = Fastify({ logger: false });
    userUpstream.get('/users', async () => ({ users: [] }));
    userUpstream.post('/users', async () => ({ created: true }));

    productUpstream = Fastify({ logger: false });
    productUpstream.get('/products', async () => ({ products: [] }));

    await userUpstream.listen({ port: 0, host: '127.0.0.1' });
    await productUpstream.listen({ port: 0, host: '127.0.0.1' });

    gateway = await buildGatewayApp({
      config: makeConfig(),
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

  it('rejects missing or invalid admin API keys with 401 and fails securely with 503 if unconfigured', async () => {
    const missingRes = await gateway.inject({ method: 'GET', url: '/admin/policies' });
    assert.equal(missingRes.statusCode, 401);

    const wrongRes = await gateway.inject({
      method: 'GET',
      url: '/admin/policies',
      headers: { 'x-admin-api-key': 'wrong-key' },
    });
    assert.equal(wrongRes.statusCode, 401);

    const unconfiguredGw = await buildGatewayApp({
      config: makeConfig({ adminApiKey: undefined }),
      logger: false,
      cleanupIntervalMs: 0,
    });
    try {
      const res = await unconfiguredGw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(res.statusCode, 503);
    } finally {
      await unconfiguredGw.close();
    }
  });

  it('supports CRUD, enable/disable, and safe deletion fallback via Admin APIs', async () => {
    // List defaults
    const listRes = await gateway.inject({
      method: 'GET',
      url: '/admin/policies',
      headers: { 'x-admin-api-key': ADMIN_KEY },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().count, 2);

    // Get by ID + 404
    const getRes = await gateway.inject({
      method: 'GET',
      url: '/admin/policies/products-policy',
      headers: { 'x-admin-api-key': ADMIN_KEY },
    });
    assert.equal(getRes.statusCode, 200);
    assert.equal(getRes.json().policy.id, 'products-policy');

    const notFoundRes = await gateway.inject({
      method: 'GET',
      url: '/admin/policies/does-not-exist',
      headers: { 'x-admin-api-key': ADMIN_KEY },
    });
    assert.equal(notFoundRes.statusCode, 404);

    // Create custom POST /api/users policy (limit 1)
    const createRes = await gateway.inject({
      method: 'POST',
      url: '/admin/policies',
      headers: { 'x-admin-api-key': ADMIN_KEY },
      payload: {
        id: 'users-post-strict',
        name: 'Strict POST Users',
        routePattern: '/api/users',
        method: 'POST',
        algorithm: 'fixed-window',
        limit: 1,
        windowMs: 60_000,
      },
    });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.json().policy.version, 1);

    // Verify custom policy takes precedence on POST /api/users
    const p1 = await gateway.inject({ method: 'POST', url: '/api/users' });
    const p2 = await gateway.inject({ method: 'POST', url: '/api/users' });
    assert.equal(p1.statusCode, 200);
    assert.equal(p2.statusCode, 429);

    // Disable custom policy -> falls back to base users-policy (GET/POST share capacity 5)
    const disableRes = await gateway.inject({
      method: 'PATCH',
      url: '/admin/policies/users-post-strict',
      headers: { 'x-admin-api-key': ADMIN_KEY },
      payload: { enabled: false },
    });
    assert.equal(disableRes.statusCode, 200);
    assert.equal(disableRes.json().policy.enabled, false);
    assert.equal(disableRes.json().policy.version, 2);

    const p3 = await gateway.inject({ method: 'POST', url: '/api/users' });
    assert.equal(p3.statusCode, 200);

    // Delete custom policy -> 204, base users-policy still protects route
    const delRes = await gateway.inject({
      method: 'DELETE',
      url: '/admin/policies/users-post-strict',
      headers: { 'x-admin-api-key': ADMIN_KEY },
    });
    assert.equal(delRes.statusCode, 204);

    // Deleting built-in default policy is rejected with 409
    const delDefaultRes = await gateway.inject({
      method: 'DELETE',
      url: '/admin/policies/users-policy',
      headers: { 'x-admin-api-key': ADMIN_KEY },
    });
    assert.equal(delDefaultRes.statusCode, 409);
  });

  it('enforces a separate rate limit on /admin endpoints', async () => {
    const strictAdminGw = await buildGatewayApp({
      config: makeConfig({ adminRateLimit: 2, adminRateWindowMs: 60_000 }),
      clock: () => now,
      logger: false,
      cleanupIntervalMs: 0,
    });
    try {
      const r1 = await strictAdminGw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      const r2 = await strictAdminGw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      const r3 = await strictAdminGw.inject({
        method: 'GET',
        url: '/admin/policies',
        headers: { 'x-admin-api-key': ADMIN_KEY },
      });
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200);
      assert.equal(r3.statusCode, 429);
    } finally {
      await strictAdminGw.close();
    }
  });
});
