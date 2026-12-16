import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker } from '../src/circuit-breaker/circuit-breaker';
import { ConfigValidationError, loadConfigFromEnv } from '../src/config';

describe('Phase 6 Configuration Validation', () => {
  it('loads defaults and rejects invalid Phase 6 configuration values', () => {
    const valid = loadConfigFromEnv({});
    assert.equal(valid.circuitBreakerEnabled, true);
    assert.equal(valid.circuitBreakerFailureThreshold, 5);
    assert.equal(valid.circuitBreakerResetTimeoutMs, 30_000);
    assert.equal(valid.circuitBreakerHalfOpenMaxRequests, 1);
    assert.equal(valid.upstreamTimeoutMs, 5000);
    assert.equal(valid.redisFailureMode, 'closed');

    assert.throws(
      () => loadConfigFromEnv({ CIRCUIT_BREAKER_FAILURE_THRESHOLD: '0' }),
      ConfigValidationError,
    );
    assert.throws(
      () => loadConfigFromEnv({ CIRCUIT_BREAKER_ENABLED: 'yes' }),
      ConfigValidationError,
    );
    assert.throws(
      () => loadConfigFromEnv({ REDIS_FAILURE_MODE: 'invalid' }),
      ConfigValidationError,
    );
    assert.throws(
      () => loadConfigFromEnv({ UPSTREAM_TIMEOUT_MS: '-10' }),
      ConfigValidationError,
    );
  });
});

describe('CircuitBreaker State Machine', () => {
  it('operates normally in CLOSED state and resets failures on success', () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({
      serviceName: 'user-service',
      failureThreshold: 3,
      resetTimeoutMs: 30_000,
      clock: () => now,
    });

    const p1 = cb.allowRequest();
    assert.equal(p1.allowed, true);
    if (p1.allowed) cb.recordFailure(p1);
    assert.equal(cb.getSnapshot().consecutiveFailures, 1);
    assert.equal(cb.getSnapshot().state, 'CLOSED');

    const p2 = cb.allowRequest();
    assert.equal(p2.allowed, true);
    if (p2.allowed) cb.recordSuccess(p2);
    assert.equal(cb.getSnapshot().consecutiveFailures, 0);
    assert.equal(cb.getSnapshot().state, 'CLOSED');
  });

  it('opens after threshold, rejects immediately while OPEN, and transitions to HALF_OPEN after cooldown', () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({
      serviceName: 'user-service',
      failureThreshold: 5,
      resetTimeoutMs: 30_000,
      clock: () => now,
    });

    for (let i = 0; i < 5; i++) {
      const p = cb.allowRequest();
      assert.equal(p.allowed, true);
      if (p.allowed) cb.recordFailure(p);
    }

    assert.equal(cb.getSnapshot().state, 'OPEN');

    // Immediately rejected while OPEN
    const rejected = cb.allowRequest();
    assert.equal(rejected.allowed, false);
    if (!rejected.allowed) {
      assert.equal(rejected.state, 'OPEN');
      assert.equal(rejected.retryAfterSeconds, 30);
    }
    assert.equal(cb.getSnapshot().totalRejectedRequests, 1);

    // Advance past 30s cooldown -> HALF_OPEN probe allowed
    now += 30_000;
    const probe = cb.allowRequest();
    assert.equal(probe.allowed, true);
    if (probe.allowed) {
      assert.equal(probe.state, 'HALF_OPEN');
      assert.equal(probe.isHalfOpenProbe, true);
    }
  });

  it('enforces concurrent half-open probe limit, closes on success, and reopens on failure', () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({
      serviceName: 'product-service',
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
      halfOpenMaxRequests: 1,
      clock: () => now,
    });

    // Open circuit
    for (let i = 0; i < 2; i++) {
      const p = cb.allowRequest();
      if (p.allowed) cb.recordFailure(p);
    }
    assert.equal(cb.getSnapshot().state, 'OPEN');

    // Move to HALF_OPEN
    now += 10_000;
    const probe1 = cb.allowRequest();
    const probe2 = cb.allowRequest();
    assert.equal(probe1.allowed, true);
    assert.equal(probe2.allowed, false); // Concurrent probe blocked

    // Probe fails -> reopens immediately
    if (probe1.allowed) cb.recordFailure(probe1);
    assert.equal(cb.getSnapshot().state, 'OPEN');

    // Wait another cooldown -> probe succeeds -> closes circuit
    now += 10_000;
    const probe3 = cb.allowRequest();
    assert.equal(probe3.allowed, true);
    if (probe3.allowed) cb.recordSuccess(probe3);

    const snap = cb.getSnapshot();
    assert.equal(snap.state, 'CLOSED');
    assert.equal(snap.consecutiveFailures, 0);
  });

  it('ignores late responses from previous circuit epochs and non-failure 4xx responses', () => {
    let now = 1_000_000;
    const cb = new CircuitBreaker({
      serviceName: 'user-service',
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
      clock: () => now,
    });

    // Dispatch an early request in epoch 0
    const slowPermit = cb.allowRequest();
    assert.equal(slowPermit.allowed, true);

    // Non-failure 4xx does not increment consecutiveFailures
    const clientErrPermit = cb.allowRequest();
    if (clientErrPermit.allowed) cb.recordNonFailure(clientErrPermit);
    assert.equal(cb.getSnapshot().consecutiveFailures, 0);

    // Two failures open the circuit (epoch transitions)
    for (let i = 0; i < 2; i++) {
      const p = cb.allowRequest();
      if (p.allowed) cb.recordFailure(p);
    }
    assert.equal(cb.getSnapshot().state, 'OPEN');

    // Late success from epoch 0 must NOT close the OPEN circuit
    if (slowPermit.allowed) cb.recordSuccess(slowPermit);
    assert.equal(cb.getSnapshot().state, 'OPEN');
  });
});
