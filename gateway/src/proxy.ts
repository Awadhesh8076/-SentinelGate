import {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RawServerBase,
  RouteGenericInterface,
} from 'fastify';
import httpProxy from '@fastify/http-proxy';
import { CircuitBreaker } from './circuit-breaker/circuit-breaker';
import { CircuitPermit } from './circuit-breaker/types';
import { GatewayConfig } from './config';

type ActivePermit = Extract<CircuitPermit, { allowed: true }>;

function isTimeoutError(err: Error & { code?: string }): boolean {
  const code = err.code || '';
  const message = err.message.toLowerCase();
  return (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ABORT_ERR' ||
    message.includes('timeout') ||
    message.includes('aborted')
  );
}

interface ServiceProxyOptions {
  upstream: string;
  prefix: string;
  rewritePrefix: string;
  timeoutMs: number;
  breaker: CircuitBreaker;
}

async function registerServiceProxy(
  app: FastifyInstance,
  options: ServiceProxyOptions,
): Promise<void> {
  const permits = new WeakMap<FastifyRequest, ActivePermit>();
  const proxyErrors = new WeakSet<FastifyRequest>();

  await app.register(async function serviceProxyScope(scope) {
    scope.addHook('preHandler', async (request, reply) => {
      const permit = options.breaker.allowRequest();
      if (!permit.allowed) {
        reply.header('Retry-After', String(permit.retryAfterSeconds));
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          message: `${options.breaker.serviceName} is temporarily unavailable (circuit ${permit.state}).`,
          retryAfterSeconds: permit.retryAfterSeconds,
        });
      }

      permits.set(request, permit);
    });

    scope.addHook('onResponse', async (request, reply) => {
      if (proxyErrors.has(request)) {
        return;
      }
      const permit = permits.get(request);
      if (!permit) {
        return;
      }

      if (reply.statusCode >= 500) {
        options.breaker.recordFailure(permit);
      } else if (reply.statusCode >= 400) {
        options.breaker.recordNonFailure(permit);
      } else {
        options.breaker.recordSuccess(permit);
      }
    });

    await scope.register(httpProxy, {
      upstream: options.upstream,
      prefix: options.prefix,
      rewritePrefix: options.rewritePrefix,
      undici: {
        headersTimeout: options.timeoutMs,
        bodyTimeout: options.timeoutMs,
      },
      http: {
        requestOptions: {
          timeout: options.timeoutMs,
        },
      },
      replyOptions: {
        timeout: options.timeoutMs,
        onError: (
          reply: FastifyReply<RouteGenericInterface, RawServerBase>,
          { error }: { error: Error },
        ): void => {
          const request = reply.request as FastifyRequest;
          proxyErrors.add(request);

          const permit = permits.get(request);
          if (permit) {
            options.breaker.recordFailure(permit);
          }

          reply.log.error(
            { err: error, service: options.breaker.serviceName },
            'Upstream proxy error',
          );

          if (isTimeoutError(error)) {
            reply.status(504).send({
              statusCode: 504,
              error: 'Gateway Timeout',
              message: `${options.breaker.serviceName} did not respond in time`,
            });
            return;
          }

          reply.status(502).send({
            statusCode: 502,
            error: 'Bad Gateway',
            message: `${options.breaker.serviceName} is currently unavailable`,
          });
        },
      },
    });
  });
}

export interface ProxyBreakers {
  userService: CircuitBreaker;
  productService: CircuitBreaker;
}

export async function registerProxyRoutes(
  app: FastifyInstance,
  config: GatewayConfig,
  breakers: ProxyBreakers,
): Promise<void> {
  await registerServiceProxy(app, {
    upstream: config.userServiceUrl,
    prefix: '/api/users',
    rewritePrefix: '/users',
    timeoutMs: config.upstreamTimeoutMs,
    breaker: breakers.userService,
  });

  await registerServiceProxy(app, {
    upstream: config.productServiceUrl,
    prefix: '/api/products',
    rewritePrefix: '/products',
    timeoutMs: config.upstreamTimeoutMs,
    breaker: breakers.productService,
  });
}
