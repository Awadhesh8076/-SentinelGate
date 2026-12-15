import { randomUUID } from 'node:crypto';
import {
  CreatePolicyInput,
  DynamicRateLimitPolicy,
  PolicyAlgorithm,
  PolicyMethod,
  UpdatePolicyInput,
  VALID_POLICY_METHODS,
} from './types';

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyValidationError';
  }
}

const POLICY_ID_REGEX = /^[a-zA-Z0-9_-]{2,64}$/;

export function normalizeRoutePattern(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) {
    throw new PolicyValidationError('routePattern must start with "/"');
  }
  if (trimmed.includes('?')) {
    throw new PolicyValidationError('routePattern must not include query parameters');
  }
  if (trimmed === '/health' || trimmed.startsWith('/health/')) {
    throw new PolicyValidationError('routePattern cannot target reserved /health endpoint');
  }
  if (trimmed === '/admin' || trimmed.startsWith('/admin/')) {
    throw new PolicyValidationError('routePattern cannot target reserved /admin endpoints');
  }

  // Remove trailing slash unless it is the root "/"
  const normalized = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;

  // Reject wildcard anywhere other than the final segment ("/api/users/*")
  const segments = normalized.split('/').slice(1);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) {
      throw new PolicyValidationError('routePattern must not contain empty path segments');
    }
    if (seg === '*' && i !== segments.length - 1) {
      throw new PolicyValidationError('Wildcard "*" is only allowed as the final segment');
    }
    if (seg.includes('*') && seg !== '*') {
      throw new PolicyValidationError('Partial wildcards are not supported; use "*" as a full segment');
    }
  }

  return normalized;
}

export function normalizeMethod(raw?: string): PolicyMethod {
  const upper = (raw ?? 'ALL').trim().toUpperCase();
  if (!VALID_POLICY_METHODS.includes(upper as PolicyMethod)) {
    throw new PolicyValidationError(
      `method must be one of: ${VALID_POLICY_METHODS.join(', ')}`,
    );
  }
  return upper as PolicyMethod;
}

interface AlgorithmParams {
  limit?: number;
  windowMs?: number;
  capacity?: number;
  refillRatePerSecond?: number;
}

type AlgorithmPart =
  | { algorithm: 'fixed-window'; config: { algorithm: 'fixed-window'; limit: number; windowMs: number } }
  | { algorithm: 'sliding-window-log'; config: { algorithm: 'sliding-window-log'; limit: number; windowMs: number } }
  | { algorithm: 'token-bucket'; config: { algorithm: 'token-bucket'; capacity: number; refillRatePerSecond: number } };

function mergeBaseWithAlgorithm(
  base: Omit<DynamicRateLimitPolicy, 'algorithm' | 'config'>,
  algoPart: AlgorithmPart,
): DynamicRateLimitPolicy {
  switch (algoPart.algorithm) {
    case 'fixed-window':
      return { ...base, algorithm: 'fixed-window', config: algoPart.config };
    case 'sliding-window-log':
      return { ...base, algorithm: 'sliding-window-log', config: algoPart.config };
    case 'token-bucket':
      return { ...base, algorithm: 'token-bucket', config: algoPart.config };
  }
}

function validateAlgorithmConfig(
  algorithm: PolicyAlgorithm,
  params: AlgorithmParams,
): AlgorithmPart {
  if (algorithm === 'fixed-window' || algorithm === 'sliding-window-log') {
    if (params.capacity !== undefined || params.refillRatePerSecond !== undefined) {
      throw new PolicyValidationError(
        `${algorithm} does not accept capacity or refillRatePerSecond`,
      );
    }
    if (
      typeof params.limit !== 'number' ||
      !Number.isInteger(params.limit) ||
      params.limit <= 0
    ) {
      throw new PolicyValidationError(
        `${algorithm} requires a positive integer "limit"`,
      );
    }
    if (
      typeof params.windowMs !== 'number' ||
      !Number.isInteger(params.windowMs) ||
      params.windowMs <= 0
    ) {
      throw new PolicyValidationError(
        `${algorithm} requires a positive integer "windowMs"`,
      );
    }

    if (algorithm === 'fixed-window') {
      return {
        algorithm: 'fixed-window',
        config: {
          algorithm: 'fixed-window',
          limit: params.limit,
          windowMs: params.windowMs,
        },
      };
    }

    return {
      algorithm: 'sliding-window-log',
      config: {
        algorithm: 'sliding-window-log',
        limit: params.limit,
        windowMs: params.windowMs,
      },
    };
  }

  if (algorithm === 'token-bucket') {
    if (params.limit !== undefined || params.windowMs !== undefined) {
      throw new PolicyValidationError(
        'token-bucket does not accept limit or windowMs',
      );
    }
    if (
      typeof params.capacity !== 'number' ||
      !Number.isInteger(params.capacity) ||
      params.capacity <= 0
    ) {
      throw new PolicyValidationError(
        'token-bucket requires a positive integer "capacity"',
      );
    }
    if (
      typeof params.refillRatePerSecond !== 'number' ||
      !Number.isFinite(params.refillRatePerSecond) ||
      params.refillRatePerSecond <= 0
    ) {
      throw new PolicyValidationError(
        'token-bucket requires a positive number "refillRatePerSecond"',
      );
    }

    return {
      algorithm: 'token-bucket',
      config: {
        algorithm: 'token-bucket',
        capacity: params.capacity,
        refillRatePerSecond: params.refillRatePerSecond,
      },
    };
  }

  throw new PolicyValidationError(
    'algorithm must be one of: fixed-window, token-bucket, sliding-window-log',
  );
}

export function buildNewPolicy(input: CreatePolicyInput, nowIso = new Date().toISOString()): DynamicRateLimitPolicy {
  const id = input.id?.trim() || `policy-${randomUUID().slice(0, 8)}`;
  if (!POLICY_ID_REGEX.test(id)) {
    throw new PolicyValidationError(
      'id must be 2-64 characters and contain only letters, numbers, "-" or "_"',
    );
  }

  const name = input.name?.trim();
  if (!name) {
    throw new PolicyValidationError('name is required');
  }

  const routePattern = normalizeRoutePattern(input.routePattern);
  const method = normalizeMethod(input.method);
  const algoPart = validateAlgorithmConfig(input.algorithm, {
    limit: input.limit,
    windowMs: input.windowMs,
    capacity: input.capacity,
    refillRatePerSecond: input.refillRatePerSecond,
  });

  return mergeBaseWithAlgorithm(
    {
      id,
      name,
      routePattern,
      method,
      enabled: input.enabled ?? true,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    algoPart,
  );
}

export function applyPolicyPatch(
  existing: DynamicRateLimitPolicy,
  patch: UpdatePolicyInput,
  nowIso = new Date().toISOString(),
): DynamicRateLimitPolicy {
  const name = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!name) {
    throw new PolicyValidationError('name cannot be empty');
  }

  const routePattern =
    patch.routePattern !== undefined
      ? normalizeRoutePattern(patch.routePattern)
      : existing.routePattern;

  const method =
    patch.method !== undefined ? normalizeMethod(patch.method) : existing.method;

  const enabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

  const targetAlgorithm = patch.algorithm ?? existing.algorithm;
  const switchingAlgorithm = patch.algorithm !== undefined && patch.algorithm !== existing.algorithm;

  let params: AlgorithmParams;
  if (switchingAlgorithm) {
    // When switching algorithms, require the new algorithm's parameters cleanly
    params = {
      limit: patch.limit,
      windowMs: patch.windowMs,
      capacity: patch.capacity,
      refillRatePerSecond: patch.refillRatePerSecond,
    };
  } else if (existing.config.algorithm === 'token-bucket') {
    params = {
      capacity: patch.capacity ?? existing.config.capacity,
      refillRatePerSecond: patch.refillRatePerSecond ?? existing.config.refillRatePerSecond,
      limit: patch.limit,
      windowMs: patch.windowMs,
    };
  } else {
    params = {
      limit: patch.limit ?? existing.config.limit,
      windowMs: patch.windowMs ?? existing.config.windowMs,
      capacity: patch.capacity,
      refillRatePerSecond: patch.refillRatePerSecond,
    };
  }

  const algoPart = validateAlgorithmConfig(targetAlgorithm, params);

  return mergeBaseWithAlgorithm(
    {
      id: existing.id,
      name,
      routePattern,
      method,
      enabled,
      version: existing.version + 1,
      isDefault: existing.isDefault,
      createdAt: existing.createdAt,
      updatedAt: nowIso,
    },
    algoPart,
  );
}
