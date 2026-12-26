import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Config } from './config.js';
import { authRoutes } from './modules/auth/routes.js';
import { dispatchRoutes } from './modules/dispatch/routes.js';
import type { Dispatcher } from './modules/dispatch/service.js';
import { evalRoutes } from './modules/eval/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { locationRoutes } from './modules/locations/routes.js';
import type { LocationStore } from './modules/locations/store.js';
import { orderRoutes } from './modules/orders/routes.js';
import { mockProviderRoutes, webhookRoutes } from './modules/payments/routes.js';
import type { TrackingFeed } from './modules/tracking/feed.js';
import type { SupportAgent } from './modules/support/agent.js';
import { supportRoutes } from './modules/support/routes.js';
import { trackingRoutes } from './modules/tracking/routes.js';
import { createRequireRole, Tokens } from './shared/auth.js';
import { closeConnectionsOnShutdown } from './shared/connections.js';
import { registerErrorHandling } from './shared/errors.js';
import { RateLimiter } from './shared/rate-limit.js';

export interface AppDeps {
  config: Config;
  logger: FastifyBaseLogger;
  pool: pg.Pool;
  redis: Redis;
  store: LocationStore;
  dispatcher: Dispatcher;
  feed: TrackingFeed;
  agent: SupportAgent | null;
}

export async function buildApp({ config, logger, pool, redis, store, dispatcher, feed, agent }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    bodyLimit: 100 * 1024,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  closeConnectionsOnShutdown(app);

  // Must be registered before the routes it documents.
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', description: 'Order dispatch and live tracking API. Any route that needs a token answers `429` with a `Retry-After` header if one account sends far too many requests.', version: '0.1.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  // The API has no pages of its own, so someone who opens the bare link gets the docs.
  app.get('/', { schema: { hide: true } }, (_request, reply) => reply.redirect('/docs'));

  const limiter = new RateLimiter(redis, logger, config.RATE_LIMIT_ENABLED);
  const tokens = new Tokens(config.JWT_SECRET);
  const requireRole = createRequireRole(app, tokens, limiter);
  healthRoutes(app, { pool, redis });
  authRoutes(app, { pool, tokens, limiter });
  orderRoutes(app, { pool, requireRole, onReady: (orderId) => dispatcher.orderReady(orderId) });
  trackingRoutes(app, { pool, store, feed, logger, requireRole });
  locationRoutes(app, { store, requireRole });
  dispatchRoutes(app, { dispatcher, requireRole });
  supportRoutes(app, { pool, store, requireRole, limiter, agent });
  await webhookRoutes(app, { pool, config });
  if (config.MOCK_PAYMENTS_ENABLED) mockProviderRoutes(app, { pool, config, requireRole });
  if (config.EVAL_HOOKS_ENABLED) evalRoutes(app, { pool, tokens, store });
  return app;
}
