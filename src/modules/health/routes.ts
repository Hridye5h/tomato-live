import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { z } from 'zod';

const CHECK_TIMEOUT_MS = 2_000;

const check = z.enum(['ok', 'down']);
const readySchema = z.object({
  status: check,
  checks: z.object({ postgres: check, redis: check }),
});

async function probe(run: () => Promise<unknown>): Promise<z.infer<typeof check>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([run(), timeout]);
    return 'ok';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export function healthRoutes(app: FastifyInstance, deps: { pool: pg.Pool; redis: Redis }): void {
  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.get(
    '/health',
    { schema: { tags: ['system'], summary: 'Process is running', response: { 200: z.object({ status: z.literal('ok') }) } } },
    () => ({ status: 'ok' as const }),
  );

  routes.get(
    '/ready',
    { schema: { tags: ['system'], summary: 'Postgres and Redis are reachable', response: { 200: readySchema, 503: readySchema } } },
    async (_request, reply) => {
      const [postgres, redis] = await Promise.all([
        probe(() => deps.pool.query('SELECT 1')),
        probe(() => deps.redis.ping()),
      ]);
      const ok = postgres === 'ok' && redis === 'ok';
      return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'down', checks: { postgres, redis } });
    },
  );
}
