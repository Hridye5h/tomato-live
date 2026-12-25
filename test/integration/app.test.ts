import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createPool } from '../../src/db/pool.js';
import { createRedis } from '../../src/redis/client.js';
import { createLogger } from '../../src/shared/logger.js';
import { testConfig } from '../env.js';

const logger = createLogger(testConfig);
let pool: pg.Pool;
let redis: Redis;
let app: FastifyInstance;

beforeAll(async () => {
  pool = createPool(testConfig.DATABASE_URL);
  redis = createRedis(testConfig.REDIS_URL, () => {});
  app = await buildApp({ logger, pool, redis });
});

afterAll(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
});

test('health and readiness are ok', async () => {
  expect((await app.inject('/health')).json()).toEqual({ status: 'ok' });
  const ready = await app.inject('/ready');
  expect(ready.statusCode).toBe(200);
  expect(ready.json()).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
});

test('readiness names the dependency that is down', async () => {
  const deadRedis = createRedis('redis://127.0.0.1:1', () => {});
  const broken = await buildApp({ logger, pool, redis: deadRedis });
  const res = await broken.inject('/ready');
  await broken.close();
  deadRedis.disconnect();

  expect(res.statusCode).toBe(503);
  expect(res.json()).toEqual({ status: 'down', checks: { postgres: 'ok', redis: 'down' } });
});

test('API docs are served and list the routes', async () => {
  expect((await app.inject('/docs')).statusCode).toBe(200);
  const spec = (await app.inject('/docs/json')).json<{ paths: Record<string, unknown> }>();
  expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/health', '/ready']));
});
