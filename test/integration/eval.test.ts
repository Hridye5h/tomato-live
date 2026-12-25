import { afterAll, beforeAll, expect, test } from 'vitest';
import { Tokens } from '../../src/shared/auth.js';
import { testConfig } from '../env.js';
import { startTestApp, type TestApp } from '../harness.js';

interface Actor {
  id: string;
  token: string;
}
interface Actors {
  riders: (Actor & { capacity: number })[];
  restaurants: Actor[];
  customers: Actor[];
}

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

const near = { lat: 12.9716, lng: 77.5946 };
const create = (payload: object, on = t) => on.app.inject({ method: 'POST', url: '/api/eval/actors', payload });

test('returns exactly the shape in the brief, with working tokens', async () => {
  const res = await create({ riders: 3, restaurants: 2, customers: 4, near, rider_capacity: 2 });
  expect(res.statusCode).toBe(201);
  const body = res.json<Actors>();
  expect(Object.keys(body).sort()).toEqual(['customers', 'restaurants', 'riders']);
  expect([body.riders.length, body.restaurants.length, body.customers.length]).toEqual([3, 2, 4]);
  expect(Object.keys(body.riders[0]!).sort()).toEqual(['capacity', 'id', 'token']);
  expect(Object.keys(body.customers[0]!).sort()).toEqual(['id', 'token']);

  const tokens = new Tokens(testConfig.JWT_SECRET);
  for (const [role, actors] of [['rider', body.riders], ['restaurant', body.restaurants], ['customer', body.customers]] as const) {
    for (const actor of actors) expect(await tokens.verify(actor.token)).toEqual({ id: actor.id, role });
  }
});

test('riders are stored near the point, with the requested capacity', async () => {
  const { riders } = (await create({ riders: 20, near, rider_capacity: 1 })).json<Actors>();
  const { rows } = await t.pool.query<{ capacity: number; load: number; last_lat: number; last_lng: number }>(
    'SELECT * FROM riders WHERE id = ANY($1)',
    [riders.map((r) => r.id)],
  );
  expect(rows).toHaveLength(20);
  for (const row of rows) {
    expect(row).toMatchObject({ capacity: 1, load: 0 });
    expect(Math.abs(row.last_lat - near.lat)).toBeLessThan(0.01);
    expect(Math.abs(row.last_lng - near.lng)).toBeLessThan(0.01);
  }
});

test.each([{ riders: -1 }, { riders: 501 }, { riders: 1.5 }, { riders: 1, near: { lat: 200, lng: 0 } }, { riders: 1, rider_capacity: 0 }])(
  'refuses %o',
  async (body) => {
    expect((await create(body)).statusCode).toBe(400);
  },
);

test('the route does not exist unless it is enabled', async () => {
  const off = await startTestApp({ EVAL_HOOKS_ENABLED: false });
  const res = await create({ riders: 1 }, off);
  const docs = (await off.app.inject('/docs/json')).body;
  await off.close();
  expect(res.statusCode).toBe(404);
  expect(docs).not.toContain('/api/eval/actors');
});
