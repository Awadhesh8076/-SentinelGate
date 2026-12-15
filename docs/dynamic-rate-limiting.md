# Phase 5: Dynamic Rate-Limiting Policies & Admin APIs

## 1. Overview

In Phase 5, SentinelGate moves from static TypeScript route policies to **dynamic policies** stored in Redis (or in-memory for unit tests). Administrators can create, inspect, update, enable/disable, and delete policies at runtime via `/admin/policies` without restarting any gateway instance.

---

## 2. Policy Model & Validation (`gateway/src/policies/`)

Each `DynamicRateLimitPolicy` contains:
- `id`: Unique policy identifier (`2–64` alphanumeric, `-`, `_`)
- `name`: Human-readable name
- `routePattern`: Path pattern starting with `/` (supports prefix `/api/users`, wildcard `/api/users/*`, and parameters `/api/users/:id`; `/health` and `/admin` are reserved)
- `method`: `ALL`, `GET`, `POST`, `PUT`, `PATCH`, or `DELETE`
- `algorithm`: `fixed-window`, `token-bucket`, or `sliding-window-log`
- `config`: Algorithm-specific parameters:
  - `fixed-window` / `sliding-window-log`: `limit` (positive integer), `windowMs` (positive integer)
  - `token-bucket`: `capacity` (positive integer), `refillRatePerSecond` (positive number)
- `enabled`: Boolean (`true` by default)
- `version`: Integer starting at `1`, incremented atomically on every `PATCH`
- `isDefault`: Marks built-in default policies (`users-policy`, `products-policy`)
- `createdAt` / `updatedAt`: ISO-8601 timestamps

Incompatible parameters (e.g., passing `capacity` to `sliding-window-log` or `limit` to `token-bucket`) are rejected with `400 Bad Request`.

### Deterministic Route Matching & Precedence (`matcher.ts`)
1. Only `enabled: true` policies are considered.
2. Specific HTTP methods (`GET`, `POST`, etc.) take precedence over `ALL`.
3. More specific route patterns win: non-wildcard > wildcard (`/*`), more static segments, then more total segments (e.g. `/api/users/special` > `/api/users/:id` > `/api/users`).
4. `id` ascending breaks any remaining ties.

Creating or updating a policy with the same `(routePattern, method)` as another policy is rejected with `409 Conflict`.

---

## 3. Policy Storage & Concurrency (`redis-repository.ts` & `memory-repository.ts`)

- **Redis Hash Storage:** Policies are stored in `<REDIS_KEY_PREFIX>:policies` (field = `policy.id`, value = JSON).
- **Idempotent Default Seeding:** `<REDIS_KEY_PREFIX>:policies_initialized` (`SET ... NX`) ensures defaults are seeded once on first boot and **never overwrite** administrator edits on restart.
- **Atomic Concurrency Control:** `CREATE`, `UPDATE`, and `DELETE` run inside **atomic Redis Lua scripts**. `PATCH` supports `expectedVersion` for optimistic locking—if two admins update the same policy concurrently, one succeeds (`200`) and the other receives `409 Conflict`.
- **Safe Deletion:** Built-in default policies (`isDefault: true`) cannot be deleted (`409 Conflict`) so core routes are never accidentally left unprotected; admins can disable them via `PATCH { "enabled": false }`. Deleting a custom specific policy (e.g. `POST /api/users`) safely falls back to the base `users-policy`.

---

## 4. Policy Synchronization & Counter Migration Strategy

### Synchronization Strategy
- On every protected request, the gateway reads the latest policies directly from Redis (`repository.list()` via `HVALS`).
- **Trade-off:** This avoids stale in-memory policy caches and guarantees immediate consistency across all gateway instances (`3000`, `3010`, `3020`), at the cost of **one extra Redis `HVALS` round-trip per protected request** before executing the rate-limit Lua script.

### Counter Behavior When Policies Change
Rate-limit counter keys use `<REDIS_KEY_PREFIX>:<policyId>:<algorithm>:<clientIp>` (intentionally omitting `version` and `limit`):
- **Metadata / `limit` / `capacity` changes (same algorithm):** Existing counters are **preserved**, not silently reset. Repeatedly editing `limit` (`5 -> 2 -> 4`) cannot be abused to wipe client usage.
- **Algorithm changes (e.g., `sliding-window-log` -> `token-bucket`):** Because `<algorithm>` is part of the Redis key, the new algorithm uses a fresh compatible Redis data structure (`Hash` vs `Sorted Set`) without `WRONGTYPE` errors, while the old key expires via TTL.

---

## 5. Admin API Security (`gateway/src/admin/`)

- Protected by `ADMIN_API_KEY` environment variable and `x-admin-api-key` request header.
- Uses SHA-256 + `crypto.timingSafeEqual` for constant-time comparison.
- Fastify logger redacts `req.headers["x-admin-api-key"]` so credentials are never logged.
- Fails securely with `503 Service Unavailable` if `ADMIN_API_KEY` is not configured.
- Protected by a separate rate limiter (`ADMIN_RATE_LIMIT=30` per `ADMIN_RATE_WINDOW_MS=60000` by default) to prevent brute-force attempts.
- `/admin/*` routes are handled directly by Fastify and never forwarded to upstream services.
