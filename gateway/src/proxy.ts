import { FastifyInstance, FastifyReply, RawServerBase, RouteGenericInterface } from 'fastify';
import httpProxy from '@fastify/http-proxy';
import { GatewayConfig } from './config';

function isTimeoutError(err: Error & { code?: string }): boolean {
  const code = err.code || '';
  const message = err.message.toLowerCase();
  return (
    code === 'ETIMEDOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'ABORT_ERR' ||
    message.includes('timeout')
  );
}

function createProxyErrorHandler(serviceName: string) {
  return (
    reply: FastifyReply<RouteGenericInterface, RawServerBase>,
    { error }: { error: Error },
  ): void => {
    reply.log.error({ err: error, service: serviceName }, 'Upstream proxy error');

    if (isTimeoutError(error)) {
      reply.status(504).send({
        error: 'Gateway Timeout',
        message: `${serviceName} did not respond in time`,
      });
      return;
    }

    reply.status(502).send({
      error: 'Bad Gateway',
      message: `${serviceName} is currently unavailable`,
    });
  };
}

export async function registerProxyRoutes(
  app: FastifyInstance,
  config: GatewayConfig,
): Promise<void> {
  await app.register(httpProxy, {
    upstream: config.userServiceUrl,
    prefix: '/api/users',
    rewritePrefix: '/users',
    replyOptions: {
      timeout: config.upstreamTimeoutMs,
      onError: createProxyErrorHandler('user-service'),
    },
  });

  await app.register(httpProxy, {
    upstream: config.productServiceUrl,
    prefix: '/api/products',
    rewritePrefix: '/products',
    replyOptions: {
      timeout: config.upstreamTimeoutMs,
      onError: createProxyErrorHandler('product-service'),
    },
  });
}
