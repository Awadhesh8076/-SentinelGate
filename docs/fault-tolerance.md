# Phase 6: Circuit Breaker & Fault Tolerance

## 1. Circuit Breaker State Machine (`gateway/src/circuit-breaker/`)

Each upstream microservice (`user-service` and `product-service`) has its own independent `CircuitBreaker` instance so a failure in one service never blocks a healthy service.

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN : consecutiveFailures >= threshold (default 5)
    OPEN --> HALF_OPEN : cooldown elapsed (default 30s)
    HALF_OPEN --> CLOSED : probe succeeds (2xx/3xx/4xx)
    HALF_OPEN --> OPEN : probe fails (5xx / timeout / network error)
```

### Key Guarantees
- **Epoch (Generation) Protection:** Every state transition increments `epoch`. Late responses from an older `epoch` are ignored for state transitions so slow in-flight requests from before an `OPEN` transition cannot accidentally close or corrupt the circuit.
- **Concurrent Half-Open Probe Limit:** In `HALF_OPEN`, only `CIRCUIT_BREAKER_HALF_OPEN_MAX_REQUESTS` (default `1`) probe is allowed in flight; concurrent requests are immediately rejected with `503` and `Retry-After: 1`.
- **Failure Classification:**
  - **Qualifying upstream failures:** `ECONNREFUSED`, `ECONNRESET`, network errors (`502 Bad Gateway`), upstream timeouts (`504 Gateway Timeout`), and upstream `5xx` responses.
  - **Non-qualifying responses:** Client `4xx` responses, gateway `429` rate-limit responses, and Redis `503` errors do **not** increment upstream failure counts.
- **No Automatic Retries:** Non-idempotent requests (`POST`, `PATCH`, `DELETE`) are never automatically retried.

### Architecture Decision: Instance-Local State
Circuit breaker state is intentionally kept **local to each gateway instance** in Phase 6.
- **Why:** Fast (`O(1)` memory, zero extra Redis round-trips on the proxy path) and continues protecting upstreams even during a Redis outage.
- **Distributed limitation:** Each gateway instance (`3000`, `3010`, `3020`) opens/closes its own circuit independently based on the upstream responses it observes.

---

## 2. Upstream Timeout Handling

`@fastify/http-proxy` is configured with `UPSTREAM_TIMEOUT_MS` (default `5000ms`) for both `undici` (`headersTimeout`, `bodyTimeout`) and `http` (`requestOptions.timeout`) + `replyOptions.timeout`. Timed-out requests are aborted, sockets are released, the failure is recorded on the circuit breaker, and the client receives `504 Gateway Timeout`.

---

## 3. Redis Fail-Open vs. Fail-Closed & Automatic Recovery

Controlled by `REDIS_FAILURE_MODE` (`closed` by default, or `open`):
- **`closed` (default):** Any Redis policy-lookup or rate-limiter failure returns `503 Service Unavailable`.
- **`open`:**
  - Only genuine Redis connectivity/timeout errors (`isRedisBackendError`) trigger fail-open; unrelated programming errors are never silently bypassed.
  - **Eligible routes** (e.g., `/api/users`, `/api/products`) proceed to the upstream service with `X-RateLimit-Degraded: true` and `X-RateLimit-Mode: fail-open` headers (no fabricated `X-RateLimit-Remaining` header, and no silent fallback to independent in-memory counters).
  - **Circuit breakers remain active** during fail-open mode.
  - **Sensitive routes** (`/api/auth`, `/api/payments`, `/api/billing`, `/api/admin`) and **Admin APIs** (`/admin/*`) **always fail closed**.

### Startup & Automatic Recovery
If Redis is unavailable when the gateway starts, `buildGatewayApp()` logs a warning and continues starting rather than crashing. `ioredis` reconnects in the background (`retryStrategy` bounded up to `2000ms`, `enableOfflineQueue: false`, bounded `connectTimeout` and `commandTimeout`). Once Redis comes back online, default policies are lazily seeded idempotently and distributed rate limiting resumes automatically.

---

## 4. Circuit Breaker Monitoring (`GET /admin/circuit-breakers`)

Authenticated with `x-admin-api-key` and protected by the `/admin` rate limiter. Returns `scope: "current-gateway-instance"` and per-service snapshots (`serviceName`, `state`, `consecutiveFailures`, `totalForwardedRequests`, `totalUpstreamFailures`, `totalRejectedRequests`, `lastFailureAt`, `recoveryEligibleAt`).
