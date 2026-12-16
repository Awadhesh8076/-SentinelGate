# SentinelGate – Distributed API Gateway & Rate Limiter

> A modular, distributed API Gateway and Rate Limiter built with **Node.js**, **TypeScript**, **Fastify**, **Redis 7**, and **atomic Lua scripts** to protect backend microservices from traffic spikes, abuse, and race conditions across horizontally scaled gateway instances.

---

## 1. Project Overview

**SentinelGate** sits in front of downstream microservices, enforces per-route rate-limiting policies before proxying traffic, and synchronizes rate-limit state across multiple gateway instances using Redis and atomic Lua execution.

This repository currently implements **Phases 1–6**:
- Multi-service project structure (`gateway`, `user-service`, `product-service`)
- Reverse proxy routing with path rewriting, upstream timeouts (`504`), and error handling (`502`/`503`)
- Three rate-limiting algorithms implemented from scratch (**Token Bucket**, **Sliding Window Log**, **Fixed Window**) in both in-memory and distributed Redis + Lua modes
- **Dynamic rate-limiting policies** stored in Redis and managed at runtime via authenticated **Admin REST APIs** (`/admin/policies`) without restarting gateways
- **Circuit Breakers & Fault Tolerance** with per-service `CLOSED`/`OPEN`/`HALF_OPEN` state machines, configurable `REDIS_FAILURE_MODE` (`closed` / `open`), automatic Redis recovery, and `/admin/circuit-breakers` monitoring
- Automated unit, integration, and multi-gateway distributed tests

---

## 2. Problem Statement

Microservices behind a load-balanced API gateway face three common reliability challenges:
1. **Traffic Spikes & Abuse:** Unthrottled bursts can overwhelm downstream services and exhaust compute or database connections.
2. **Broken In-Memory Rate Limiting at Scale:** Storing counters in each gateway's local memory allows a client to multiply its quota by the number of gateway replicas (e.g., `3` gateways × `5` req limit = `15` requests) and loses state on restart.
3. **Read-Modify-Write Race Conditions:** Performing separate `GET` -> check -> `SET` calls against Redis over the network allows concurrent requests to race past the configured limit.

SentinelGate solves these by executing rate-limit evaluation and updates inside **atomic Redis Lua scripts** keyed by client IP and route policy.

---

## 3. System Architecture

```mermaid
flowchart LR
    Client["Client (PowerShell / HTTP)"]

    subgraph Gateways["Stateless API Gateways (Fastify + @fastify/http-proxy)"]
        GW1["Gateway :3000"]
        GW2["Gateway :3010"]
        GW3["Gateway :3020"]
    end

    Redis[("Redis 7\nAtomic Lua Scripts\nHashes & Sorted Sets")]

    subgraph Services["Downstream Microservices"]
        US["User Service :3001"]
        PS["Product Service :3002"]
    end

    Client --> GW1
    Client --> GW2
    Client --> GW3

    GW1 <-->|"EVAL Lua (onRequest)"| Redis
    GW2 <-->|"EVAL Lua (onRequest)"| Redis
    GW3 <-->|"EVAL Lua (onRequest)"| Redis

    GW1 -->|"/api/users -> /users"| US
    GW2 -->|"/api/users -> /users"| US
    GW3 -->|"/api/products -> /products"| PS
```

**Request Lifecycle:**
1. Incoming requests hit the Fastify `onRequest` hook **before** `@fastify/http-proxy` forwards anything upstream.
2. `/health` bypasses rate limiting; `/api/users/*` and `/api/products/*` are matched to their configured policy.
3. Client identity uses `request.ip` with `trustProxy: false` (client-supplied `X-Forwarded-For` headers are not blindly trusted).
4. If allowed, the request is proxied to the target microservice with `X-RateLimit-Limit` and `X-RateLimit-Remaining` headers.
5. If blocked, the gateway immediately returns `429 Too Many Requests` with `Retry-After`—blocked traffic never reaches backend services.
6. If Redis is unreachable in `redis` mode, the gateway returns `503 Service Unavailable` instead of silently falling back to isolated in-memory counters.

---

## 4. Implemented vs. Planned Features

### Implemented (Phases 1–6)
- **Reverse Proxy & Routing:** Fastify + `@fastify/http-proxy` forwarding `/api/users` (`:3001`) and `/api/products` (`:3002`) with path rewriting, method/body/query preservation, and `502`/`504` upstream error handling.
- **Sample Microservices:** In-memory Fastify `user-service` and `product-service` with CRUD-style `GET`/`POST` and `/health` endpoints.
- **From-Scratch Rate Limiters (In-Memory & Redis):**
  - Token Bucket (Redis Hash + Lua)
  - Sliding Window Log (Redis Sorted Set + UUID members + Lua)
  - Fixed Window (Redis Hash + Lua)
- **Dynamic Policies & Admin REST APIs (Phase 5):**
  - Full CRUD + enable/disable via `/admin/policies` (`GET`, `POST`, `PATCH`, `DELETE`) without gateway restarts.
  - Redis-backed shared policy storage with atomic Lua updates, `expectedVersion` optimistic concurrency, and idempotent default seeding.
  - Admin security with `ADMIN_API_KEY`, `x-admin-api-key` constant-time verification, logger redaction, and separate `/admin` rate limiting.
  - Deterministic route matching (method specificity > exact/param > wildcard) and conflict prevention (`409 Conflict`).
- **Circuit Breakers & Fault Tolerance (Phase 6):**
  - Independent per-service circuit breakers (`CLOSED`, `OPEN`, `HALF_OPEN`) with epoch protection for late responses, `503` + `Retry-After` when open, and `GET /admin/circuit-breakers` monitoring.
  - Configurable `UPSTREAM_TIMEOUT_MS` (`504 Gateway Timeout`) and `REDIS_FAILURE_MODE` (`closed` default, or `open` with `X-RateLimit-Degraded: true`, sensitive-route protection, and automatic Redis recovery).
- **Configurable Storage Mode:** Switch between `RATE_LIMIT_STORAGE=redis` (default) and `RATE_LIMIT_STORAGE=memory`.
- **Multi-Instance Consistency:** Shared state and shared policies across gateways on ports `3000`, `3010`, and `3020`.
- **Automated Test Suite:** 36 unit, integration, and Redis distributed tests using `node:test` and `tsx`.

### Planned (Not Yet Implemented)
- **Real-Time Observability Dashboard (Phase 7):** Live throughput, 429 rate, and circuit-state UI using React, Tailwind CSS, and Socket.io.
- **Full-Stack Containerization & k6 Load Benchmarks (Phase 8):** Dockerfiles for all services and reproducible k6 load-test scripts.

---

## 5. Technology Stack

| Layer | Implemented | Planned |
| :--- | :--- | :--- |
| **Runtime & Language** | Node.js v24.x, TypeScript | — |
| **API Gateway & Proxy** | Fastify v5, `@fastify/http-proxy` | — |
| **Distributed State** | Redis 7 (`redis:7-alpine`), `ioredis`, Lua (`EVAL`) | — |
| **Testing** | Node.js Test Runner (`node:test`), `tsx` | `k6` load testing |
| **Infrastructure** | Docker Compose (Redis) | Full-stack Docker Compose |
| **Resilience & UI** | Controlled `503` on Redis failure | Circuit Breaker, Fail-Open, React + Tailwind + Socket.io |

---

## 6. Rate-Limiting Algorithms

| Algorithm | Route Policy | Configuration | How It Works |
| :--- | :--- | :--- | :--- |
| **Token Bucket** | `/api/users/*` | Capacity `5`, Refill `1 token/sec` | Refills continuously based on elapsed time up to `capacity`; allows short bursts while enforcing steady throughput. |
| **Sliding Window Log** | `/api/products/*` | Limit `5` requests / `60s` | Tracks exact request timestamps in a rolling window and prunes expired entries; eliminates fixed-window boundary bursts. |
| **Fixed Window** | Configurable alternative | Configurable `limit` & `windowMs` | Counts requests per fixed time interval (`floor(now / windowMs) * windowMs`); included for comparison and learning. |

---

## 7. Distributed Rate Limiting Using Redis & Lua

- **Atomicity:** Every rate-limit check-and-update runs inside a single `EVAL` Lua script on Redis's single-threaded event loop, eliminating race conditions under concurrent load.
- **Clock Consistency:** Scripts call `redis.call('TIME')` so all gateway instances share the exact same clock.
- **Collision-Free Sorted Sets:** Sliding Window Log stores unique `crypto.randomUUID()` members per request so simultaneous requests in the same millisecond never overwrite one another.
- **Bounded Memory:** Keys automatically expire via `EXPIRE` TTLs.

For line-by-line Lua script explanations and deep-dive architecture notes, see [docs/distributed-rate-limiting.md](docs/distributed-rate-limiting.md).

---

## 8. Installation & Setup (Windows PowerShell)

### Prerequisites
- Node.js `v24.x` (with `npm`)
- Docker Desktop (for Redis)
- Git

### 1. Install Dependencies
```powershell
cd gateway; npm install
cd ..\services\user-service; npm install
cd ..\product-service; npm install
cd ..\..
```

### 2. Configure Environment (Optional)
Copy `.env.example` to `.env` if you want to customize defaults:
```powershell
Copy-Item .env.example .env
```

Default configuration values:
| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | Gateway listening port |
| `USER_SERVICE_URL` | `http://localhost:3001` | Upstream User Service URL |
| `PRODUCT_SERVICE_URL` | `http://localhost:3002` | Upstream Product Service URL |
| `RATE_LIMIT_STORAGE` | `redis` | `redis` or `memory` |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis connection string |
| `REDIS_CONNECT_TIMEOUT_MS` | `2000` | Bounded Redis connect timeout |
| `REDIS_COMMAND_TIMEOUT_MS` | `1000` | Bounded Redis command timeout |
| `REDIS_KEY_PREFIX` | `sentinelgate:rl` | Shared Redis key namespace |
| `ADMIN_API_KEY` | *(unset)* | Required secret for `/admin/*` endpoints (`503` if unset) |
| `ADMIN_RATE_LIMIT` | `30` | Max admin requests per window per IP |
| `ADMIN_RATE_WINDOW_MS` | `60000` | Admin rate-limit window duration in ms |

### 3. Build TypeScript
```powershell
cd gateway; npm run build
cd ..\services\user-service; npm run build
cd ..\product-service; npm run build
cd ..\..
```

### 4. Run Services (Separate Terminals)
```powershell
# Terminal 1: Redis
docker compose up -d --wait

# Terminal 2: User Service (:3001)
cd services\user-service; npm run dev

# Terminal 3: Product Service (:3002)
cd services\product-service; npm run dev

# Terminal 4: Gateway 1 (:3000)
cd gateway; $env:PORT="3000"; $env:ADMIN_API_KEY="my-secret-admin-key"; npm run dev

# Optional Terminals 5 & 6: Additional Gateway Instances (:3010, :3020)
cd gateway; $env:PORT="3010"; $env:ADMIN_API_KEY="my-secret-admin-key"; npm run dev
cd gateway; $env:PORT="3020"; $env:ADMIN_API_KEY="my-secret-admin-key"; npm run dev
```

---

## 9. API Endpoints

### Gateway
| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Gateway health status (excluded from rate limiting) |
| `*` | `/api/users` | Proxied to User Service `/users` (Default: Token Bucket `5` capacity, `1/s` refill) |
| `*` | `/api/products` | Proxied to Product Service `/products` (Default: Sliding Window Log `5` req / `60s`) |

### Admin REST APIs (Requires `x-admin-api-key` header)
| Method | Path | Status Codes | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/admin/policies` | `200`, `401`, `429`, `503` | List all rate-limiting policies |
| `GET` | `/admin/policies/:id` | `200`, `401`, `404`, `429`, `503` | Get a single policy by ID |
| `POST` | `/admin/policies` | `201`, `400`, `401`, `409`, `429`, `503` | Create a new dynamic policy |
| `PATCH` | `/admin/policies/:id` | `200`, `400`, `401`, `404`, `409`, `429`, `503` | Update, enable, or disable a policy (`expectedVersion` supported) |
| `DELETE` | `/admin/policies/:id` | `204`, `401`, `404`, `409`, `429`, `503` | Delete a custom policy (`409` for protected default policies) |
| `GET` | `/admin/circuit-breakers` | `200`, `401`, `429`, `503` | Inspect per-service circuit breaker states and metrics on this gateway instance |

For policy synchronization and counter migration, see [docs/dynamic-rate-limiting.md](docs/dynamic-rate-limiting.md). For circuit breaker and fault-tolerance details, see [docs/fault-tolerance.md](docs/fault-tolerance.md).

### Backend Services
- **User Service (`:3001`)**: `GET /health`, `GET /users`, `GET /users/:id`, `POST /users`
- **Product Service (`:3002`)**: `GET /health`, `GET /products`, `GET /products/:id`, `POST /products`

### Rate-Limit Headers & Error Responses
- `X-RateLimit-Limit`: Configured limit/capacity for the matched route policy.
- `X-RateLimit-Remaining`: Whole requests/tokens remaining.
- `Retry-After`: Seconds until the next request can succeed (included on `429` responses).
- `429 Too Many Requests`: Returned when quota is exceeded; request is never proxied upstream.
- `502 Bad Gateway` / `504 Gateway Timeout`: Returned when a downstream service is unreachable or times out.
- `503 Service Unavailable`: Returned when Redis is unreachable in `redis` storage mode.

---

## 10. Docker Commands

```powershell
# Start Redis 7 container in background and wait for health check
docker compose up -d --wait

# Check container status
docker ps --filter name=sentinelgate-redis

# Verify Redis responsiveness
docker exec sentinelgate-redis redis-cli ping

# Inspect active rate-limit keys
docker exec sentinelgate-redis redis-cli KEYS "sentinelgate:rl:*"

# Stop and remove Redis container
docker compose down
```

---

## 11. Testing Instructions

### Automated Unit, Integration & Distributed Tests
Ensure Redis is running (`docker compose up -d --wait`), then run:
```powershell
cd gateway
npx tsx --test tests/*.test.ts
```

### Manual Multi-Gateway Burst Test (PowerShell)
With `user-service`, `product-service`, Redis, and three gateways running on `3000`, `3010`, and `3020`:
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

### Admin API Examples (PowerShell & Postman)

**Example `POST /admin/policies` body (Sliding Window Log):**
```json
{
  "id": "users-post-strict",
  "name": "Strict POST Users",
  "routePattern": "/api/users",
  "method": "POST",
  "algorithm": "sliding-window-log",
  "limit": 2,
  "windowMs": 60000
}
```

**Example `PATCH /admin/policies/products-policy` body:**
```json
{
  "limit": 2,
  "expectedVersion": 1
}
```

**PowerShell Admin & Multi-Gateway Dynamic Update Test:**
```powershell
$headers = @{ "x-admin-api-key" = "my-secret-admin-key" }

# List policies
Invoke-RestMethod -Uri "http://127.0.0.1:3000/admin/policies" -Method Get -Headers $headers

# Update products-policy limit to 2 across all running gateways without restart
Invoke-RestMethod -Uri "http://127.0.0.1:3000/admin/policies/products-policy" -Method Patch -Headers $headers -ContentType "application/json" -Body '{"limit":2}'
```
*(In Postman, set method to `PATCH`, URL to `http://127.0.0.1:3000/admin/policies/products-policy`, header `x-admin-api-key`, and raw JSON body.)*

---

## 12. Actual Test Results

All checks below were executed against the current codebase:

- **TypeScript Compilation (`npm run build`)**:
  - `gateway`, `services/user-service`, and `services/product-service` all compiled with exit code `0`.
- **Automated Test Suite (`npx tsx --test tests/*.test.ts`)**:
  - **36 / 36 tests passed** across **11 suites** (`0` failed, `0` skipped, `8388.4 ms`):
    - `Phase 6 Configuration Validation` (`1/1`)
    - `CircuitBreaker State Machine` (`4/4`): `CLOSED` reset, `OPEN` threshold + `Retry-After` + `HALF_OPEN`, concurrent probe protection + recovery/reopen, epoch protection for late responses + `4xx` non-failure
    - `Phase 6 Fault Tolerance & Recovery Integration` (`3/3`): per-service breaker isolation + `504` timeout + `/admin/circuit-breakers`, Redis fail-closed (`503`) vs fail-open (`X-RateLimit-Degraded`) + secure admin + active breaker, automatic Redis recovery
    - `Dynamic Policy Validation & Route Precedence` (`3/3`)
    - `Admin REST API & Dynamic In-Memory Gateway` (`3/3`)
    - `Dynamic Policies with Redis Integration` (`4/4`)
    - `Gateway Rate Limiting Integration` (`3/3`)
    - `FixedWindowRateLimiter` (`3/3`), `TokenBucketRateLimiter` (`3/3`), `SlidingWindowLogRateLimiter` (`2/2`)
    - `Redis Distributed Rate Limiting Integration` (`7/7`)
- **Live 3-Gateway Phase 5 Verification (Ports `3000`, `3010`, `3020` on `/api/products`)**:
  - Initial requests to `3000`, `3010`, `3020` all returned `200` with `X-RateLimit-Limit: 5` and `Remaining` decrementing `4 -> 3 -> 2`.
  - Unauthenticated `GET /admin/policies` returned `401 Unauthorized`.
  - Authenticated `PATCH /admin/policies/products-policy` (`limit: 2`) returned `200` (`version: 2`); subsequent requests to `3000`, `3010`, and `3020` immediately returned `429` with `X-RateLimit-Limit: 2` without restarting.
  - Authenticated `PATCH` raising `limit: 4` (`version: 3`) immediately allowed `1` more request on `3010` (`200`, `Remaining: 0`), confirming counter preservation.

---

## 13. Current Limitations

- **Extra Redis Lookup per Request:** Reading policies from Redis on each protected request adds one `HVALS` round-trip per request (trading a small latency overhead for zero stale caches).
- **Fail-Closed on Redis Outage:** If Redis goes down, protected endpoints and `/admin/*` return `503 Service Unavailable`.
- **Single Redis Node:** Uses a single Redis instance without Sentinel or Cluster replication.
- **No Frontend or Load Benchmarks Yet:** The React dashboard and k6 load-test scripts are not yet implemented.

---

## 14. Future Development Roadmap

- **Phase 6 (Planned):** Circuit Breaker for downstream services and configurable Fail-Open / Fail-Closed modes for Redis outages.
- **Phase 7 (Planned):** Real-time monitoring dashboard (React, Tailwind CSS, Socket.io) displaying live throughput, blocked requests, and circuit states.
- **Phase 8 (Planned):** Full-stack Docker Compose setup and k6 load-testing benchmarks.
