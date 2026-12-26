import pg from 'pg';
import { runMigrations } from '../src/db/migrations.js';
import { createPool } from '../src/db/pool.js';
import { createRedis } from '../src/redis/client.js';
import { dispatchTestConfig, simulationTestConfig, testConfig } from './env.js';

/** Empties the test Redis indexes and recreates the test databases, so every run also proves the migrations work from empty. */
export default async function setup(): Promise<void> {
  await Promise.all([testConfig, dispatchTestConfig, simulationTestConfig].map(reset));
}

async function reset({ DATABASE_URL, REDIS_URL }: { DATABASE_URL: string; REDIS_URL: string }): Promise<void> {
  const url = new URL(DATABASE_URL);
  const name = url.pathname.slice(1);
  if (!/^\w+_test$/.test(name)) throw new Error(`Refusing to recreate "${name}": test databases must end in _test`);
  if (!/\/[1-9]\d*$/.test(REDIS_URL)) throw new Error('Refusing to empty Redis: tests need an index other than 0');

  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    // template0, because two databases cannot be copied from the default template at the same time.
    await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  } finally {
    await admin.end();
  }

  const redis = createRedis(REDIS_URL, () => {});
  await redis.flushdb();
  redis.disconnect();

  const pool = createPool(DATABASE_URL);
  try {
    await runMigrations(pool);
  } finally {
    await pool.end();
  }
}
