import Redis from 'ioredis';
import {
  PolicyConflictError,
  PolicyNotFoundError,
  PolicyRepository,
} from './repository';
import {
  CreatePolicyInput,
  DynamicRateLimitPolicy,
  UpdatePolicyInput,
} from './types';
import { applyPolicyPatch, buildNewPolicy } from './validation';

const CREATE_POLICY_LUA = `
local hash_key = KEYS[1]
local id = ARGV[1]
local route_pattern = ARGV[2]
local method = ARGV[3]
local policy_json = ARGV[4]

if redis.call('HEXISTS', hash_key, id) == 1 then
  return { 'CONFLICT_ID', id }
end

local all_values = redis.call('HVALS', hash_key)
for _, raw in ipairs(all_values) do
  local existing = cjson.decode(raw)
  if existing.routePattern == route_pattern and existing.method == method then
    return { 'CONFLICT_ROUTE', existing.id }
  end
end

redis.call('HSET', hash_key, id, policy_json)
return { 'OK' }
`;

const UPDATE_POLICY_LUA = `
local hash_key = KEYS[1]
local id = ARGV[1]
local expected_version = tonumber(ARGV[2])
local route_pattern = ARGV[3]
local method = ARGV[4]
local updated_json = ARGV[5]

local raw = redis.call('HGET', hash_key, id)
if raw == false then
  return { 'NOT_FOUND' }
end

local current = cjson.decode(raw)
if tonumber(current.version) ~= expected_version then
  return { 'CONFLICT_VERSION', tostring(current.version) }
end

local all_values = redis.call('HVALS', hash_key)
for _, other_raw in ipairs(all_values) do
  local other = cjson.decode(other_raw)
  if other.id ~= id and other.routePattern == route_pattern and other.method == method then
    return { 'CONFLICT_ROUTE', other.id }
  end
end

redis.call('HSET', hash_key, id, updated_json)
return { 'OK' }
`;

const DELETE_POLICY_LUA = `
local hash_key = KEYS[1]
local id = ARGV[1]

local raw = redis.call('HGET', hash_key, id)
if raw == false then
  return { 'NOT_FOUND' }
end

local current = cjson.decode(raw)
if current.isDefault == true then
  return { 'CONFLICT_DEFAULT' }
end

redis.call('HDEL', hash_key, id)
return { 'OK' }
`;

export class RedisPolicyRepository implements PolicyRepository {
  private readonly redis: Redis;
  private readonly policiesHashKey: string;
  private readonly initFlagKey: string;

  constructor(redis: Redis, keyPrefix: string) {
    this.redis = redis;
    this.policiesHashKey = `${keyPrefix}:policies`;
    this.initFlagKey = `${keyPrefix}:policies_initialized`;
  }

  async initDefaults(defaults: DynamicRateLimitPolicy[]): Promise<void> {
    // Only seed defaults once so admin edits or deletions are preserved across restarts
    const acquired = await this.redis.set(this.initFlagKey, '1', 'NX');
    if (acquired !== 'OK') {
      return;
    }

    for (const policy of defaults) {
      await this.redis.hsetnx(
        this.policiesHashKey,
        policy.id,
        JSON.stringify(policy),
      );
    }
  }

  async list(): Promise<DynamicRateLimitPolicy[]> {
    const values = await this.redis.hvals(this.policiesHashKey);
    return values
      .map((raw) => JSON.parse(raw) as DynamicRateLimitPolicy)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getById(id: string): Promise<DynamicRateLimitPolicy | null> {
    const raw = await this.redis.hget(this.policiesHashKey, id);
    return raw ? (JSON.parse(raw) as DynamicRateLimitPolicy) : null;
  }

  async create(input: CreatePolicyInput): Promise<DynamicRateLimitPolicy> {
    const policy = buildNewPolicy(input);
    const res = (await this.redis.eval(
      CREATE_POLICY_LUA,
      1,
      this.policiesHashKey,
      policy.id,
      policy.routePattern,
      policy.method,
      JSON.stringify(policy),
    )) as [string, string?];

    if (res[0] === 'CONFLICT_ID') {
      throw new PolicyConflictError(`Policy with id "${policy.id}" already exists`);
    }
    if (res[0] === 'CONFLICT_ROUTE') {
      throw new PolicyConflictError(
        `A policy ("${res[1]}") already exists for ${policy.method} ${policy.routePattern}`,
      );
    }

    return policy;
  }

  async update(
    id: string,
    patch: UpdatePolicyInput,
  ): Promise<DynamicRateLimitPolicy> {
    const existing = await this.getById(id);
    if (!existing) {
      throw new PolicyNotFoundError(id);
    }

    if (
      patch.expectedVersion !== undefined &&
      existing.version !== patch.expectedVersion
    ) {
      throw new PolicyConflictError(
        `Version conflict for policy "${id}": expected ${patch.expectedVersion}, actual ${existing.version}`,
      );
    }

    const updated = applyPolicyPatch(existing, patch);
    const res = (await this.redis.eval(
      UPDATE_POLICY_LUA,
      1,
      this.policiesHashKey,
      id,
      existing.version,
      updated.routePattern,
      updated.method,
      JSON.stringify(updated),
    )) as [string, string?];

    if (res[0] === 'NOT_FOUND') {
      throw new PolicyNotFoundError(id);
    }
    if (res[0] === 'CONFLICT_VERSION') {
      throw new PolicyConflictError(
        `Concurrent update conflict for policy "${id}": current version is ${res[1]}`,
      );
    }
    if (res[0] === 'CONFLICT_ROUTE') {
      throw new PolicyConflictError(
        `Another policy ("${res[1]}") already exists for ${updated.method} ${updated.routePattern}`,
      );
    }

    return updated;
  }

  async delete(id: string): Promise<void> {
    const res = (await this.redis.eval(
      DELETE_POLICY_LUA,
      1,
      this.policiesHashKey,
      id,
    )) as [string];

    if (res[0] === 'NOT_FOUND') {
      throw new PolicyNotFoundError(id);
    }
    if (res[0] === 'CONFLICT_DEFAULT') {
      throw new PolicyConflictError(
        `Default policy "${id}" cannot be deleted; disable it using PATCH instead`,
      );
    }
  }
}
