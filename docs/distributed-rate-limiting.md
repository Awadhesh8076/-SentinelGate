# Distributed Rate Limiting with Redis & Atomic Lua Scripts

## 1. Why In-Memory Rate Limiting Fails Across Multiple Servers

In Phase 3, each gateway instance kept its own `Map` in Node.js heap memory. When you scale horizontally behind a load balancer (for example, running 3 gateway instances on ports `3000`, `3010`, and `3020`):
- Each gateway only sees the requests routed to itself, allowing a client with a limit of `5` to send up to `3 × 5 = 15` requests.
- Restarting a gateway wipes its in-memory counters and resets every client's quota.

Moving rate-limit state into **Redis** gives all gateway instances a single shared source of truth.

---

## 2. Redis Architecture

- **Redis 7.x (`redis:7-alpine`)** runs via `docker-compose.yml`, bound to `127.0.0.1:6379` with a `redis-cli ping` health check.
- Each gateway creates **one reusable `ioredis` client** at startup (`gateway/src/redis/client.ts`) with bounded `connectTimeout` (`2000ms`), `commandTimeout` (`1000ms`), `maxRetriesPerRequest: 1`, and `enableOfflineQueue: false`.
- Storage mode is controlled by `RATE_LIMIT_STORAGE` (`redis` by default, or `memory` for local unit/in-memory testing).
- If Redis is unavailable, the gateway **does not** silently fall back to independent in-memory counters; it logs the error and returns a controlled **HTTP `503 Service Unavailable`** response.

---

## 3. Race Conditions & Why Atomic Lua Scripts Are Required

If TypeScript performed separate `GET` -> check -> `SET` commands over the network, two concurrent requests could both read `remaining = 1` at the same time and both be allowed, exceeding the limit.

Redis executes each **Lua script (`EVAL`) atomically** on its single-threaded command loop. No other client or gateway instance can interleave commands while a Lua script runs, and `redis.call('TIME')` provides a single consistent clock across all gateways.

---

## 4. Redis Data Structures, Key Naming, and TTL

### Key Naming
All gateway instances share the exact same key namespace:
```text
<REDIS_KEY_PREFIX>:<policyId>:<algorithm>:<clientIp>
```
Examples:
- `sentinelgate:rl:users-policy:token-bucket:127.0.0.1`
- `sentinelgate:rl:products-policy:sliding-window-log:127.0.0.1`

### Data Structures & TTLs
- **Token Bucket (Redis Hash)**: Stores `tokens` and `last_refill`. TTL refreshes on every request (`max(60, ceil(capacity / refillRate) * 2)` seconds) so idle clients are evicted automatically.
- **Sliding Window Log (Redis Sorted Set)**: Score = `now_ms`, Member = `crypto.randomUUID()` (so simultaneous requests in the same millisecond never overwrite each other). TTL = `ceil(windowMs / 1000)` seconds.
- **Fixed Window (Redis Hash)**: Stores `count` and `window_start`. TTL = `ceil(windowMs / 1000)` seconds.

---

## 5. Line-by-Line Lua Script Explanations

### A. Token Bucket (`gateway/src/rate-limiter/redis/redis-token-bucket.ts`)
1. `local time = redis.call('TIME')` and `now_ms = ...`: Gets Redis server time in milliseconds.
2. `HMGET key 'tokens' 'last_refill'`: Reads current tokens and last refill timestamp.
3. If missing, initializes `tokens = capacity`. Otherwise calculates `elapsed_seconds * refill_rate` and caps at `capacity`.
4. If `tokens >= 1`, decrements by `1` (`allowed = 1`, `remaining = math.floor(tokens)`).
5. Otherwise sets `allowed = 0` and computes `retry_after_seconds` from `1 - tokens`.
6. `HSET` + `EXPIRE`: Persists the updated bucket and refreshes TTL.

### B. Sliding Window Log (`gateway/src/rate-limiter/redis/redis-sliding-window-log.ts`)
1. Gets `now_ms` from `redis.call('TIME')` and computes `window_start = now_ms - window_ms`.
2. `ZREMRANGEBYSCORE key 0 window_start`: Removes all expired timestamps outside the rolling window.
3. `ZCARD key`: Counts remaining valid requests.
4. If `count < limit`, calls `ZADD key now_ms member_id` with a unique UUID member and refreshes `EXPIRE`.
5. Reads the oldest member via `ZRANGE key 0 0 WITHSCORES` to compute `reset_at` and `retry_after_seconds`.

### C. Fixed Window (`gateway/src/rate-limiter/redis/redis-fixed-window.ts`)
1. Computes `window_start = math.floor(now_ms / window_ms) * window_ms` from Redis `TIME` so all gateways agree on window boundaries.
2. Reads `count` and `window_start` via `HMGET`; resets `count = 0` if a new window has started.
3. If `count < limit`, increments `count`, writes `HSET`, refreshes `EXPIRE`, and allows the request.

---

## 6. Running & Testing Multiple Gateways (Windows PowerShell)

### Start Redis
```powershell
docker compose up -d --wait
```

### Start Backend Services & 3 Gateway Instances (Separate Terminals)
```powershell
# Terminal 1: User Service (3001)
cd services\user-service; npm run dev

# Terminal 2: Product Service (3002)
cd services\product-service; npm run dev

# Terminal 3: Gateway 1 (3000)
cd gateway; $env:PORT="3000"; npm run dev

# Terminal 4: Gateway 2 (3010)
cd gateway; $env:PORT="3010"; npm run dev

# Terminal 5: Gateway 3 (3020)
cd gateway; $env:PORT="3020"; npm run dev
```

### Test Shared State Across All 3 Gateways (PowerShell)
```powershell
$ports = @(3000, 3010, 3000, 3020, 3010, 3020, 3000)
1..$ports.Length | ForEach-Object {
  $p = $ports[$_ - 1]
  try {
    $res = Invoke-WebRequest -Uri "http://127.0.0.1:$p/api/products" -Method Get -UseBasicParsing
    "Req $_ (port $p) -> $($res.StatusCode) | Remaining: $($res.Headers['X-RateLimit-Remaining'])"
  } catch {
    $resp = $_.Exception.Response
    "Req $_ (port $p) -> $([int]$resp.StatusCode) | Retry-After: $($resp.Headers['Retry-After'])"
  }
}
```

### Actual Distributed Test Results
- **Automated suite (`npx tsx --test tests/*.test.ts`)**: `18` tests across `5` suites passed (`0` failed), covering 3-gateway shared state, 15-request concurrency atomicity, gateway restart persistence, Redis `503` failure handling, token refill, sorted-set unique members + expiration, and fixed-window boundaries.
- **Live 3-gateway run (ports `3000`, `3010`, `3020`) on `/api/products` (Sliding Window Log, limit `5` / `60s`)**:
  - Requests 1–5 across ports `3000 -> 3010 -> 3000 -> 3020 -> 3010`: all returned `200` with `Remaining` decrementing `4 -> 3 -> 2 -> 1 -> 0`.
  - Requests 6–7 on ports `3020` and `3000`: both returned `429 Too Many Requests` with `Retry-After: 60`.

---

## 7. Current Limitations
- **Fail-closed on Redis outage:** Returns `503` if Redis is down; configurable fail-open and circuit-breaker mechanisms are planned for the next phase.
- **Static policies:** Route policies are defined in `gateway/src/rate-limiter/policies.ts`.
- **Single Redis instance:** No Redis Sentinel/Cluster high availability yet.
