import {
  CreatePolicyInput,
  DynamicRateLimitPolicy,
  UpdatePolicyInput,
} from './types';

export class PolicyNotFoundError extends Error {
  constructor(id: string) {
    super(`Policy "${id}" not found`);
    this.name = 'PolicyNotFoundError';
  }
}

export class PolicyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyConflictError';
  }
}

export interface PolicyRepository {
  initDefaults(defaults: DynamicRateLimitPolicy[]): Promise<void>;
  list(): Promise<DynamicRateLimitPolicy[]>;
  getById(id: string): Promise<DynamicRateLimitPolicy | null>;
  create(input: CreatePolicyInput): Promise<DynamicRateLimitPolicy>;
  update(id: string, patch: UpdatePolicyInput): Promise<DynamicRateLimitPolicy>;
  delete(id: string): Promise<void>;
}
