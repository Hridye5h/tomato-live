import { randomUUID } from 'node:crypto';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { healthRoutes } from './modules/health/routes.js';
import { registerErrorHandling } from './shared/errors.js';

export interface AppDeps {
  logger: FastifyBaseLogger;
  pool: pg.Pool;
  redis: Redis;
}

export async function buildApp({ logger, pool, redis }: AppDeps): Promise<FastifyInstance> {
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
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  healthRoutes(app, { pool, redis });
  return app;
}
