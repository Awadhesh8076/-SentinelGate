import { DynamicRateLimitPolicy } from './types';

function stripWildcard(pattern: string): { base: string; hasWildcard: boolean } {
  if (pattern.endsWith('/*')) {
    return { base: pattern.slice(0, -2) || '/', hasWildcard: true };
  }
  return { base: pattern, hasWildcard: false };
}

function matchesRoutePattern(path: string, pattern: string): boolean {
  const { base, hasWildcard } = stripWildcard(pattern);
  const patternSegments = base === '/' ? [] : base.split('/').slice(1);
  const pathSegments = path === '/' ? [] : path.split('/').slice(1);

  if (patternSegments.some((seg) => seg.startsWith(':'))) {
    // Parameterized route (e.g. /api/users/:id or /api/users/:id/*)
    if (hasWildcard) {
      if (pathSegments.length < patternSegments.length) return false;
    } else if (pathSegments.length !== patternSegments.length) {
      return false;
    }

    for (let i = 0; i < patternSegments.length; i++) {
      const pSeg = patternSegments[i];
      if (pSeg.startsWith(':')) continue;
      if (pathSegments[i] !== pSeg) return false;
    }
    return true;
  }

  // Static prefix or wildcard route: matches exact path or any subpath (e.g. /api/users -> /api/users/1)
  if (base === '/') return true;
  return path === base || path.startsWith(`${base}/`);
}

function getPatternScore(pattern: string): [number, number, number] {
  const { base, hasWildcard } = stripWildcard(pattern);
  const segments = base === '/' ? [] : base.split('/').slice(1);
  const paramCount = segments.filter((s) => s.startsWith(':')).length;
  const staticCount = segments.length - paramCount;

  // Higher tuple = higher precedence:
  // 1. Non-wildcard > wildcard
  // 2. More static segments
  // 3. More total segments
  return [hasWildcard ? 0 : 1, staticCount, segments.length];
}

function comparePolicies(a: DynamicRateLimitPolicy, b: DynamicRateLimitPolicy): number {
  // 1. Specific HTTP method beats 'ALL'
  const aMethodScore = a.method === 'ALL' ? 0 : 1;
  const bMethodScore = b.method === 'ALL' ? 0 : 1;
  if (aMethodScore !== bMethodScore) {
    return bMethodScore - aMethodScore;
  }

  // 2. More specific route pattern wins
  const aScore = getPatternScore(a.routePattern);
  const bScore = getPatternScore(b.routePattern);
  for (let i = 0; i < 3; i++) {
    if (aScore[i] !== bScore[i]) {
      return bScore[i] - aScore[i];
    }
  }

  // 3. Deterministic tie-breaker
  return a.id.localeCompare(b.id);
}

/**
 * Finds the highest-precedence enabled policy matching the request path and method.
 */
export function matchPolicy(
  path: string,
  method: string,
  policies: DynamicRateLimitPolicy[],
): DynamicRateLimitPolicy | undefined {
  const normalizedMethod = method.toUpperCase();

  const candidates = policies.filter((policy) => {
    if (!policy.enabled) return false;
    if (policy.method !== 'ALL' && policy.method !== normalizedMethod) return false;
    return matchesRoutePattern(path, policy.routePattern);
  });

  if (candidates.length === 0) {
    return undefined;
  }

  candidates.sort(comparePolicies);
  return candidates[0];
}
