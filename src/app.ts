import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import type { Config } from './config.js';
import { authRoutes } from './modules/auth/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { locationRoutes } from './modules/locations/routes.js';
import { LocationStore } from './modules/locations/store.js';
import { orderRoutes } from './modules/orders/routes.js';
import { mockProviderRoutes, webhookRoutes } from './modules/payments/routes.js';
import { createRequireRole, Tokens } from './shared/auth.js';
import { registerErrorHandling } from './shared/errors.js';

export interface AppDeps {
  config: Config;
  logger: FastifyBaseLogger;
  pool: pg.Pool;
  redis: Redis;
}

export async function buildApp({ config, logger, pool, redis }: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger,
    genReqId: () => randomUUID(),
    bodyLimit: 100 * 1024,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);

  // Must be registered before the routes it documents.
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', description: 'Order dispatch and live tracking API', version: '0.1.0' },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  const tokens = new Tokens(config.JWT_SECRET);
  const requireRole = createRequireRole(app, tokens);
  const store = new LocationStore(redis);
  healthRoutes(app, { pool, redis });
  authRoutes(app, { pool, tokens });
  orderRoutes(app, { pool, requireRole });
  locationRoutes(app, { store, requireRole });
  await webhookRoutes(app, { pool, config });
  if (config.MOCK_PAYMENTS_ENABLED) mockProviderRoutes(app, { pool, config, requireRole });
  if (config.EVAL_HOOKS_ENABLED) evalRoutes(app, { pool, tokens, store });
  return app;
}
