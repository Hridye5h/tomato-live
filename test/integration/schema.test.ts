import type pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { runMigrations } from '../../src/db/migrations.js';
import { createPool } from '../../src/db/pool.js';
import { testConfig } from '../env.js';

let pool: pg.Pool;
let orderId: string;
let riders: string[];

async function insertUser(role: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("INSERT INTO users (role, name) VALUES ($1, 'Test') RETURNING id", [role]);
  return rows[0]!.id;
}

const insertOffer = (riderId: string, status: string) =>
  pool.query(
    `INSERT INTO offers (order_id, rider_id, round, status, distance_m, expires_at)
     VALUES ($1, $2, 0, $3, 100, clock_timestamp() + interval '30 seconds')`,
    [orderId, riderId, status],
  );

beforeAll(async () => {
  pool = createPool(testConfig.DATABASE_URL);
  const customer = await insertUser('customer');
  const restaurant = await insertUser('restaurant');
  riders = [await insertUser('rider'), await insertUser('rider')];
  await pool.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, 12.97, 77.59)', [restaurant]);
  await pool.query('INSERT INTO riders (id) SELECT unnest($1::uuid[])', [riders]);
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng, promised_at)
     VALUES ($1, $2, '[]', 100, 12.98, 77.60, now()) RETURNING id`,
    [customer, restaurant],
  );
  orderId = rows[0]!.id;
});

afterAll(async () => {
  // These offers were inserted without reserving load, which other tests would report as a broken invariant.
  await pool.query('DELETE FROM offers WHERE order_id = $1', [orderId]);
  await pool.end();
});

test('starting several instances together is safe, and nothing is applied twice', async () => {
  const runs = await Promise.all([runMigrations(pool), runMigrations(pool), runMigrations(pool)]);
  expect(runs).toEqual([[], [], []]);
});

test('I3: load can never pass capacity or go below zero', async () => {
  const setLoad = (load: number) => pool.query('UPDATE riders SET load = $2 WHERE id = $1', [riders[0], load]);
  await expect(setLoad(3)).rejects.toThrow('riders_check');
  await expect(setLoad(-1)).rejects.toThrow('riders_check');
});

test.each([
  ['I2: one open offer', 'OFFERED', 'one_open_offer'],
  ['I1: one accepted offer', 'ACCEPTED', 'one_accepted_offer'],
])('%s per order, even when two are inserted at once', async (_name, status, index) => {
  const results = await Promise.allSettled(riders.map((id) => insertOffer(id, status)));
  const failed = results.filter((r) => r.status === 'rejected');
  expect(failed).toHaveLength(1);
  expect(String(failed[0]!.reason)).toContain(index);
});
