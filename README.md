# SentinelGate – Distributed API Gateway & Rate Limiter

> A modular, distributed API Gateway and Rate Limiter built with **Node.js**, **TypeScript**, **Fastify**, **Redis 7**, and **atomic Lua scripts** to protect backend microservices from traffic spikes, abuse, and race conditions across horizontally scaled gateway instances.

---

## 1. Project Overview

**SentinelGate** sits in front of downstream microservices, enforces per-route rate-limiting policies before proxying traffic, and synchronizes rate-limit state across multiple gateway instances using Redis and atomic Lua execution.

This repository currently implements **Phases 1–4**:
- Multi-service project structure (`gateway`, `user-service`, `product-service`)
- Reverse proxy routing with path rewriting and upstream error handling
- Three rate-limiting algorithms implemented from scratch (**Token Bucket**, **Sliding Window Log**, **Fixed Window**) in both in-memory and distributed Redis + Lua modes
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

### Implemented (Phases 1–4)
- **Reverse Proxy & Routing:** Fastify + `@fastify/http-proxy` forwarding `/api/users` (`:3001`) and `/api/products` (`:3002`) with path rewriting, method/body/query preservation, and `502`/`504` upstream error handling.
- **Sample Microservices:** In-memory Fastify `user-service` and `product-service` with CRUD-style `GET`/`POST` and `/health` endpoints.
- **From-Scratch Rate Limiters (In-Memory & Redis):**
  - Token Bucket (Redis Hash + Lua)
  - Sliding Window Log (Redis Sorted Set + UUID members + Lua)
  - Fixed Window (Redis Hash + Lua)
- **Configurable Storage Mode:** Switch between `RATE_LIMIT_STORAGE=redis` (default) and `RATE_LIMIT_STORAGE=memory`.
- **Multi-Instance Consistency:** Shared state across gateways on ports `3000`, `3010`, and `3020` using Redis server `TIME` and unified key prefixing (`sentinelgate:rl:<policy>:<algorithm>:<ip>`).
- **Automated Test Suite:** 18 unit, integration, and Redis distributed tests using `node:test` and `tsx`.

### Planned (Not Yet Implemented)
- **Fail-Open & Circuit Breaker Mechanisms (Phase 5):** Configurable fail-open fallback when Redis is down and circuit breakers for unhealthy downstream services.
- **Real-Time Observability Dashboard (Phase 6):** Live throughput, 429 rate, and circuit-state UI using React, Tailwind CSS, and Socket.io.
- **Full-Stack Containerization & k6 Load Benchmarks (Phase 7):** Dockerfiles for all services and reproducible k6 load-test scripts.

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
cd gateway; $env:PORT="3000"; npm run dev

# Optional Terminals 5 & 6: Additional Gateway Instances (:3010, :3020)
cd gateway; $env:PORT="3010"; npm run dev
cd gateway; $env:PORT="3020"; npm run dev
```

---

## 9. API Endpoints

### Gateway
| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Gateway health status (excluded from rate limiting) |
| `*` | `/api/users` | Proxied to User Service `/users` (Token Bucket: `5` capacity, `1/s` refill) |
| `*` | `/api/products` | Proxied to Product Service `/products` (Sliding Window Log: `5` req / `60s`) |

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

---

## 12. Actual Test Results

All checks below were executed against the current codebase:

- **TypeScript Compilation (`npm run build`)**:
  - `gateway`, `services/user-service`, and `services/product-service` all compiled with exit code `0`.
- **Automated Test Suite (`npx tsx --test tests/*.test.ts`)**:
  - **18 / 18 tests passed** across **5 suites** (`0` failed, `0` skipped, `4791.3 ms`):
    - `Gateway Rate Limiting Integration` (`3/3`): `/health` exclusion, Token Bucket blocking before upstream, independent Sliding Window Log state.
    - `FixedWindowRateLimiter` (`3/3`): limit enforcement, window resets, client isolation & cleanup.
    - `TokenBucketRateLimiter` (`3/3`): capacity enforcement, elapsed-time refill, capacity cap & fractional retry calculation, client isolation & cleanup.
    - `SlidingWindowLogRateLimiter` (`2/2`): rolling expiration, client isolation & cleanup.
    - `Redis Distributed Rate Limiting Integration` (`7/7`): shared state across 3 gateway instances, 15-request concurrent Lua atomicity, persistence across gateway restarts, controlled HTTP `503` when Redis is unreachable, Redis Token Bucket refill & TTL, Sorted Set unique UUID members & expiration, Redis Fixed Window boundaries.
- **Live 3-Gateway Distributed Test (Ports `3000`, `3010`, `3020` on `/api/products`, `5` req / `60s`)**:
  - Requests 1–5 (`3000 -> 3010 -> 3000 -> 3020 -> 3010`): all returned `200` with `X-RateLimit-Remaining` decrementing `4 -> 3 -> 2 -> 1 -> 0`.
  - Requests 6–7 (`3020`, `3000`): both returned `429 Too Many Requests` with `Retry-After: 60`.

---

## 13. Current Limitations

- **Fail-Closed on Redis Outage:** If Redis goes down, rate-limited endpoints return `503 Service Unavailable` rather than failing open.
- **Static Route Policies:** Policies are defined in `gateway/src/rate-limiter/policies.ts` rather than loaded dynamically.
- **Single Redis Node:** Uses a single Redis instance without Sentinel or Cluster replication.
- **No Frontend or Load Benchmarks Yet:** The React dashboard and k6 load-test scripts are not yet implemented.

---

## 14. Future Development Roadmap

- **Phase 5 (Planned):** Circuit Breaker for downstream services and configurable Fail-Open / Fail-Closed modes for Redis outages.
- **Phase 6 (Planned):** Real-time monitoring dashboard (React, Tailwind CSS, Socket.io) displaying live throughput, blocked requests, and circuit states.
- **Phase 7 (Planned):** Full-stack Docker Compose setup and k6 load-testing benchmarks.
