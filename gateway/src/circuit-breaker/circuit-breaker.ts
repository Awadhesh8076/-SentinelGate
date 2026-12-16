import { Clock } from '../rate-limiter/types';
import {
  CircuitBreakerOptions,
  CircuitBreakerSnapshot,
  CircuitPermit,
  CircuitState,
} from './types';

export class CircuitBreaker {
  readonly serviceName: string;
  private readonly enabled: boolean;
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxRequests: number;
  private readonly clock: Clock;

  private state: CircuitState = 'CLOSED';
  private epoch = 0;
  private consecutiveFailures = 0;
  private halfOpenInFlight = 0;
  private nextAttemptAt: number | null = null;

  private totalForwardedRequests = 0;
  private totalUpstreamFailures = 0;
  private totalRejectedRequests = 0;
  private lastFailureAt: number | null = null;

  constructor(options: CircuitBreakerOptions) {
    this.serviceName = options.serviceName;
    this.enabled = options.enabled ?? true;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000;
    this.halfOpenMaxRequests = options.halfOpenMaxRequests ?? 1;
    this.clock = options.clock ?? (() => Date.now());

    if (this.failureThreshold <= 0) {
      throw new Error('CircuitBreaker: failureThreshold must be greater than 0');
    }
    if (this.resetTimeoutMs <= 0) {
      throw new Error('CircuitBreaker: resetTimeoutMs must be greater than 0');
    }
    if (this.halfOpenMaxRequests <= 0) {
      throw new Error('CircuitBreaker: halfOpenMaxRequests must be greater than 0');
    }
  }

  allowRequest(): CircuitPermit {
    if (!this.enabled) {
      this.totalForwardedRequests += 1;
      return {
        allowed: true,
        epoch: this.epoch,
        state: this.state,
        isHalfOpenProbe: false,
      };
    }

    const now = this.clock();

    if (this.state === 'OPEN') {
      if (this.nextAttemptAt !== null && now < this.nextAttemptAt) {
        this.totalRejectedRequests += 1;
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((this.nextAttemptAt - now) / 1000),
        );
        return {
          allowed: false,
          state: 'OPEN',
          retryAfterSeconds,
        };
      }

      // Cooldown elapsed: transition OPEN -> HALF_OPEN for recovery probing
      this.state = 'HALF_OPEN';
      this.epoch += 1;
      this.halfOpenInFlight = 0;
    }

    if (this.state === 'HALF_OPEN') {
      if (this.halfOpenInFlight >= this.halfOpenMaxRequests) {
        this.totalRejectedRequests += 1;
        return {
          allowed: false,
          state: 'HALF_OPEN',
          retryAfterSeconds: 1,
        };
      }

      this.halfOpenInFlight += 1;
      this.totalForwardedRequests += 1;
      return {
        allowed: true,
        epoch: this.epoch,
        state: 'HALF_OPEN',
        isHalfOpenProbe: true,
      };
    }

    this.totalForwardedRequests += 1;
    return {
      allowed: true,
      epoch: this.epoch,
      state: 'CLOSED',
      isHalfOpenProbe: false,
    };
  }

  recordSuccess(permit: Extract<CircuitPermit, { allowed: true }>): void {
    if (!this.enabled) return;

    if (permit.isHalfOpenProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }

    // Ignore late responses from an older circuit state/epoch
    if (permit.epoch !== this.epoch) {
      return;
    }

    if (this.state === 'HALF_OPEN') {
      this.closeCircuit();
    } else if (this.state === 'CLOSED') {
      this.consecutiveFailures = 0;
    }
  }

  /**
   * Used for non-qualifying responses such as client HTTP 4xx errors.
   * Upstream responded cleanly, so it does not count as an upstream failure.
   */
  recordNonFailure(permit: Extract<CircuitPermit, { allowed: true }>): void {
    if (!this.enabled) return;

    if (permit.isHalfOpenProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }

    if (permit.epoch !== this.epoch) {
      return;
    }

    if (this.state === 'HALF_OPEN') {
      this.closeCircuit();
    }
  }

  recordFailure(permit: Extract<CircuitPermit, { allowed: true }>): void {
    if (!this.enabled) return;

    const now = this.clock();
    this.totalUpstreamFailures += 1;
    this.lastFailureAt = now;

    if (permit.isHalfOpenProbe) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
    }

    // Ignore late failures from an older circuit state/epoch
    if (permit.epoch !== this.epoch) {
      return;
    }

    if (this.state === 'HALF_OPEN') {
      this.openCircuit(now);
      return;
    }

    if (this.state === 'CLOSED') {
      this.consecutiveFailures += 1;
      if (this.consecutiveFailures >= this.failureThreshold) {
        this.openCircuit(now);
      }
    }
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      serviceName: this.serviceName,
      enabled: this.enabled,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      totalForwardedRequests: this.totalForwardedRequests,
      totalUpstreamFailures: this.totalUpstreamFailures,
      totalRejectedRequests: this.totalRejectedRequests,
      lastFailureAt:
        this.lastFailureAt !== null ? new Date(this.lastFailureAt).toISOString() : null,
      recoveryEligibleAt:
        this.state === 'OPEN' && this.nextAttemptAt !== null
          ? new Date(this.nextAttemptAt).toISOString()
          : null,
    };
  }

  private openCircuit(now: number): void {
    this.state = 'OPEN';
    this.epoch += 1;
    this.halfOpenInFlight = 0;
    this.nextAttemptAt = now + this.resetTimeoutMs;
  }

  private closeCircuit(): void {
    this.state = 'CLOSED';
    this.epoch += 1;
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = 0;
    this.nextAttemptAt = null;
  }
}
