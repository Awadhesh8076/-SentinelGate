import { FastifyInstance, FastifyReply } from 'fastify';
import { CircuitBreaker } from '../circuit-breaker/circuit-breaker';
import {
  PolicyConflictError,
  PolicyNotFoundError,
  PolicyRepository,
} from '../policies/repository';
import { CreatePolicyInput, UpdatePolicyInput } from '../policies/types';
import { PolicyValidationError } from '../policies/validation';
import { RateLimiter } from '../rate-limiter/types';
import { createAdminAuthHook } from './auth';

export interface AdminRoutesOptions {
  repository: PolicyRepository;
  adminApiKey?: string;
  adminLimiter: RateLimiter;
  circuitBreakers?: CircuitBreaker[];
}

const createPolicySchema = {
  body: {
    type: 'object',
    required: ['name', 'routePattern', 'algorithm'],
    additionalProperties: false,
    properties: {
      id: { type: 'string', minLength: 2, maxLength: 64 },
      name: { type: 'string', minLength: 1, maxLength: 120 },
      routePattern: { type: 'string', minLength: 1, maxLength: 200 },
      method: { type: 'string', enum: ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      algorithm: { type: 'string', enum: ['fixed-window', 'token-bucket', 'sliding-window-log'] },
      limit: { type: 'integer', minimum: 1 },
      windowMs: { type: 'integer', minimum: 1 },
      capacity: { type: 'integer', minimum: 1 },
      refillRatePerSecond: { type: 'number', exclusiveMinimum: 0 },
      enabled: { type: 'boolean' },
    },
  },
};

const updatePolicySchema = {
  body: {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      routePattern: { type: 'string', minLength: 1, maxLength: 200 },
      method: { type: 'string', enum: ['ALL', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
      algorithm: { type: 'string', enum: ['fixed-window', 'token-bucket', 'sliding-window-log'] },
      limit: { type: 'integer', minimum: 1 },
      windowMs: { type: 'integer', minimum: 1 },
      capacity: { type: 'integer', minimum: 1 },
      refillRatePerSecond: { type: 'number', exclusiveMinimum: 0 },
      enabled: { type: 'boolean' },
      expectedVersion: { type: 'integer', minimum: 1 },
    },
  },
};

function handleAdminError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PolicyValidationError) {
    return reply.status(400).send({
      statusCode: 400,
      error: 'Bad Request',
      message: err.message,
    });
  }
  if (err instanceof PolicyNotFoundError) {
    return reply.status(404).send({
      statusCode: 404,
      error: 'Not Found',
      message: err.message,
    });
  }
  if (err instanceof PolicyConflictError) {
    return reply.status(409).send({
      statusCode: 409,
      error: 'Conflict',
      message: err.message,
    });
  }

  reply.log.error({ err }, 'Admin policy repository unavailable');
  return reply.status(503).send({
    statusCode: 503,
    error: 'Service Unavailable',
    message: 'Policy storage backend is temporarily unavailable.',
  });
}

export async function adminRoutes(
  app: FastifyInstance,
  options: AdminRoutesOptions,
): Promise<void> {
  // Authenticate first so unauthenticated callers always get 401/503 without probing Redis
  app.addHook('onRequest', createAdminAuthHook(options.adminApiKey));

  // Separate rate limit for /admin/* endpoints to protect against brute-force attempts
  app.addHook('onRequest', async (request, reply) => {
    try {
      const result = await options.adminLimiter.consume(request.ip);
      reply.header('X-RateLimit-Limit', String(result.limit));
      reply.header('X-RateLimit-Remaining', String(result.remaining));

      if (!result.allowed) {
        reply.header('Retry-After', String(result.retryAfterSeconds));
        return reply.status(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'Admin API rate limit exceeded. Please try again later.',
          retryAfterSeconds: result.retryAfterSeconds,
        });
      }
    } catch (err) {
      request.log.error({ err }, 'Admin rate limiter unavailable');
      return reply.status(503).send({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Rate limiting service is temporarily unavailable.',
      });
    }
  });

  app.get('/policies', async (_request, reply) => {
    try {
      const policies = await options.repository.list();
      return { count: policies.length, policies };
    } catch (err) {
      return handleAdminError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>('/policies/:id', async (request, reply) => {
    try {
      const policy = await options.repository.getById(request.params.id);
      if (!policy) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: `Policy "${request.params.id}" not found`,
        });
      }
      return { policy };
    } catch (err) {
      return handleAdminError(reply, err);
    }
  });

  app.post<{ Body: CreatePolicyInput }>(
    '/policies',
    { schema: createPolicySchema },
    async (request, reply) => {
      try {
        const policy = await options.repository.create(request.body);
        return reply.status(201).send({ policy });
      } catch (err) {
        return handleAdminError(reply, err);
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: UpdatePolicyInput }>(
    '/policies/:id',
    { schema: updatePolicySchema },
    async (request, reply) => {
      try {
        const policy = await options.repository.update(
          request.params.id,
          request.body,
        );
        return { policy };
      } catch (err) {
        return handleAdminError(reply, err);
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/policies/:id',
    async (request, reply) => {
      try {
        await options.repository.delete(request.params.id);
        return reply.status(204).send();
      } catch (err) {
        return handleAdminError(reply, err);
      }
    },
  );

  app.get('/circuit-breakers', async () => {
    return {
      scope: 'current-gateway-instance',
      note: 'Circuit breaker state and metrics are local to this gateway instance.',
      timestamp: new Date().toISOString(),
      circuitBreakers: (options.circuitBreakers ?? []).map((cb) => cb.getSnapshot()),
    };
  });
}
