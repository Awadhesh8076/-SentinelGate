import { Clock } from '../rate-limiter/types';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerOptions {
  serviceName: string;
  enabled?: boolean;
  failureThreshold?: number;
  resetTimeoutMs?: number;
  halfOpenMaxRequests?: number;
  clock?: Clock;
}

export type CircuitPermit =
  | {
      allowed: true;
      epoch: number;
      state: CircuitState;
      isHalfOpenProbe: boolean;
    }
  | {
      allowed: false;
      state: CircuitState;
      retryAfterSeconds: number;
    };

export interface CircuitBreakerSnapshot {
  serviceName: string;
  enabled: boolean;
  state: CircuitState;
  consecutiveFailures: number;
  totalForwardedRequests: number;
  totalUpstreamFailures: number;
  totalRejectedRequests: number;
  lastFailureAt: string | null;
  recoveryEligibleAt: string | null;
}
