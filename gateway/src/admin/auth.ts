import { createHash, timingSafeEqual } from 'node:crypto';
import { FastifyReply, FastifyRequest } from 'fastify';

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

export function createAdminAuthHook(adminApiKey?: string) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!adminApiKey) {
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Admin API is not configured. Set ADMIN_API_KEY to enable it.',
      });
    }

    const header = request.headers['x-admin-api-key'];
    const provided = Array.isArray(header) ? undefined : header?.trim();

    if (!provided || !constantTimeEquals(provided, adminApiKey)) {
      return reply.status(401).send({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Missing or invalid x-admin-api-key header.',
      });
    }
  };
}
