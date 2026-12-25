import { readFile } from 'node:fs/promises';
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

export interface Actor {
  id: string;
  token: string;
}
export interface Actors {
  riders: (Actor & { capacity: number })[];
  restaurants: Actor[];
  customers: Actor[];
}

export async function createActors(t: TestApp, counts: { riders?: number; restaurants?: number; customers?: number; rider_capacity?: number }): Promise<Actors> {
  const res = await t.app.inject({ method: 'POST', url: '/api/eval/actors', payload: { ...counts, near: { lat: 12.9716, lng: 77.5946 } } });
  return res.json<Actors>();
}

/** Runs scripts/invariants.sql and returns every row that breaks a rule. */
export async function brokenInvariants(pool: pg.Pool): Promise<unknown[]> {
  const sql = await readFile(new URL('../scripts/invariants.sql', import.meta.url), 'utf8');
  const results = (await pool.query(sql)) as unknown as pg.QueryResult[];
  return results.flatMap((r) => r.rows as unknown[]);
}

/**
 * Makes calls contend for one order in a known sequence. The test holds the order's lock, waits until each call
 * is queued behind it, then lets go. Postgres serves the queue in order, so nothing depends on timing.
 */
export async function contend<T>(pool: pg.Pool, orderId: string, calls: (() => Promise<T>)[]): Promise<T[]> {
  const holder = await pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pending: Promise<T>[] = [];
    for (const call of calls) {
      pending.push(call());
      await waitForQueue(pool, rows[0]!.pid, pending.length);
    }
    await holder.query('COMMIT');
    return await Promise.all(pending);
  } finally {
    holder.release();
  }
}

async function waitForQueue(pool: pg.Pool, holderPid: number, length: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    // Waiters can be blocked by the holder directly, or by a waiter ahead of them.
    const { rows } = await pool.query<{ waiting: number }>(
      `WITH RECURSIVE queue AS (
         SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
         UNION
         SELECT a.pid FROM pg_stat_activity a JOIN queue q ON q.pid = ANY(pg_blocking_pids(a.pid))
       ) SELECT count(*)::int AS waiting FROM queue`,
      [holderPid],
    );
    if (rows[0]!.waiting >= length) return;
  }
  throw new Error(`Expected ${length} calls to be waiting for the order lock`);
}
