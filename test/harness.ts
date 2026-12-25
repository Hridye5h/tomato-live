import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { buildApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createPool } from '../src/db/pool.js';
import { createRedis } from '../src/redis/client.js';
import { createLogger } from '../src/shared/logger.js';
import { testConfig } from './env.js';

export interface TestApp {
  app: FastifyInstance;
  pool: pg.Pool;
  redis: Redis;
  close: () => Promise<void>;
}

/** The real app on the test databases. */
export async function startTestApp(overrides: Partial<Config> = {}): Promise<TestApp> {
  const config = { ...testConfig, ...overrides };
  const pool = createPool(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL, () => {});
  const app = await buildApp({ config, logger: createLogger(config), pool, redis });
  return {
    app,
    pool,
    redis,
    close: async () => {
      await app.close();
      await pool.end();
      redis.disconnect();
    },
  };
}
