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

function clonePolicy(policy: DynamicRateLimitPolicy): DynamicRateLimitPolicy {
  return {
    ...policy,
    config: { ...policy.config },
  } as DynamicRateLimitPolicy;
}

export class InMemoryPolicyRepository implements PolicyRepository {
  private readonly policies = new Map<string, DynamicRateLimitPolicy>();
  private defaultsInitialized = false;

  async initDefaults(defaults: DynamicRateLimitPolicy[]): Promise<void> {
    if (this.defaultsInitialized) {
      return;
    }

    for (const policy of defaults) {
      if (!this.policies.has(policy.id)) {
        this.policies.set(policy.id, clonePolicy(policy));
      }
    }
    this.defaultsInitialized = true;
  }

  async list(): Promise<DynamicRateLimitPolicy[]> {
    return Array.from(this.policies.values())
      .map(clonePolicy)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async getById(id: string): Promise<DynamicRateLimitPolicy | null> {
    const found = this.policies.get(id);
    return found ? clonePolicy(found) : null;
  }

  async create(input: CreatePolicyInput): Promise<DynamicRateLimitPolicy> {
    const policy = buildNewPolicy(input);

    if (this.policies.has(policy.id)) {
      throw new PolicyConflictError(`Policy with id "${policy.id}" already exists`);
    }

    for (const existing of this.policies.values()) {
      if (
        existing.routePattern === policy.routePattern &&
        existing.method === policy.method
      ) {
        throw new PolicyConflictError(
          `A policy ("${existing.id}") already exists for ${policy.method} ${policy.routePattern}`,
        );
      }
    }

    this.policies.set(policy.id, clonePolicy(policy));
    return clonePolicy(policy);
  }

  async update(
    id: string,
    patch: UpdatePolicyInput,
  ): Promise<DynamicRateLimitPolicy> {
    const existing = this.policies.get(id);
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

    for (const other of this.policies.values()) {
      if (
        other.id !== id &&
        other.routePattern === updated.routePattern &&
        other.method === updated.method
      ) {
        throw new PolicyConflictError(
          `Another policy ("${other.id}") already exists for ${updated.method} ${updated.routePattern}`,
        );
      }
    }

    this.policies.set(id, clonePolicy(updated));
    return clonePolicy(updated);
  }

  async delete(id: string): Promise<void> {
    const existing = this.policies.get(id);
    if (!existing) {
      throw new PolicyNotFoundError(id);
    }
    if (existing.isDefault) {
      throw new PolicyConflictError(
        `Default policy "${id}" cannot be deleted; disable it using PATCH instead`,
      );
    }

    this.policies.delete(id);
  }
}
