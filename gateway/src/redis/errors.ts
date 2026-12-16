const REDIS_NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'EPIPE',
  'EAI_AGAIN',
]);

/**
 * Distinguishes genuine Redis connectivity/timeout errors from unrelated
 * programming errors (e.g. TypeError, ReferenceError) so bugs are never
 * silently bypassed in fail-open mode.
 */
export function isRedisBackendError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }

  const code = (err as Error & { code?: string }).code;
  if (code && REDIS_NETWORK_ERROR_CODES.has(code)) {
    return true;
  }

  const name = err.name;
  const msg = err.message.toLowerCase();

  if (name === 'MaxRetriesPerRequestError') {
    return true;
  }

  return (
    msg.includes('stream isn\'t writeable') ||
    msg.includes('enableofflinequeue') ||
    msg.includes('connection is closed') ||
    msg.includes('command timed out') ||
    msg.includes('connect etimedout') ||
    msg.includes('connect econnrefused') ||
    msg.includes('redis')
  );
}
