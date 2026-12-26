import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import type { Tokens } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import type { RateLimiter } from '../../shared/rate-limit.js';
import { loginSchema, registerSchema, sessionSchema } from './schemas.js';
import { login, registerUser } from './service.js';

export function authRoutes(app: FastifyInstance, deps: { pool: pg.Pool; tokens: Tokens; limiter: RateLimiter }): void {
  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Create a customer, restaurant or rider account',
        body: registerSchema,
        response: { 201: sessionSchema, 400: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const user = await registerUser(deps.pool, request.body);
      return reply.status(201).send({ ...user, token: await deps.tokens.sign(user) });
    },
  );

  routes.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange an email and password for a token, valid for 24 hours',
        body: loginSchema,
        response: { 200: sessionSchema, 400: errorSchema, 401: errorSchema, 429: errorSchema },
      },
    },
    async (request, reply) => {
      await deps.limiter.enforce('login', request.body.email, reply);
      const user = await login(deps.pool, request.body);
      return { ...user, token: await deps.tokens.sign(user) };
    },
  );
}
