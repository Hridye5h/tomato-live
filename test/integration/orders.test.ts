import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import type { Order } from '../../src/modules/orders/schemas.js';
import { ORDER_STATUSES, type OrderStatus, TRANSITIONS } from '../../src/modules/orders/state-machine.js';
import { Tokens } from '../../src/shared/auth.js';
import { testConfig } from '../env.js';
import { type Actor, type Actors, brokenInvariants, createActors, startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
let actors: Actors;
let customer: Actor, otherCustomer: Actor, restaurant: Actor, otherRestaurant: Actor, admin: Actor;

beforeAll(async () => {
  t = await startTestApp();
  actors = await createActors(t, { riders: 12, restaurants: 2, customers: 2 });
  [customer, otherCustomer] = actors.customers as [Actor, Actor];
  [restaurant, otherRestaurant] = actors.restaurants as [Actor, Actor];
  const id = randomUUID();
  admin = { id, token: await new Tokens(testConfig.JWT_SECRET).sign({ id, role: 'admin' }) };
});
afterEach(async () => expect(await brokenInvariants(t.pool)).toEqual([]));
afterAll(() => t.close());

const auth = (actor: Actor) => ({ authorization: `Bearer ${actor.token}` });
const body = () => ({
  restaurant_id: restaurant.id,
  items: [{ name: 'Masala dosa', quantity: 3, price: 0.1 }, { name: 'Coffee', quantity: 1, price: 20 }],
  drop: { lat: 12.98, lng: 77.6 },
});
const place = (key: string | undefined, payload: object = body(), as = customer) =>
  t.app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(as), ...(key && { 'idempotency-key': key }) }, payload });
const read = (id: string, as: Actor) => t.app.inject({ url: `/api/orders/${id}`, headers: auth(as) });
const move = (id: string, status: string, as: Actor) =>
  t.app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: auth(as), payload: { status } });
const newOrder = async () => (await place(randomUUID())).json<Order>().id;
const pay = (id: string) => t.pool.query("UPDATE orders SET payment_status = 'PAID' WHERE id = $1", [id]);
const code = (res: { json: () => unknown }) => (res.json() as { error: { code: string } }).error.code;
const load = async (rider: Actor) =>
  (await t.pool.query<{ load: number }>('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0]!.load;

/** What Phase 5's accept will do: the rider holds one slot and the order. */
async function assign(orderId: string, rider: Actor, status: OrderStatus = 'READY') {
  await t.pool.query('WITH r AS (UPDATE riders SET load = load + 1 WHERE id = $2) UPDATE orders SET rider_id = $2, status = $3 WHERE id = $1', [
    orderId, rider.id, status,
  ]);
}

test('a new order is PLACED, unpaid, and priced exactly', async () => {
  const res = await place(randomUUID());
  expect(res.statusCode).toBe(201);
  const order = res.json<Order>();
  expect(order).toMatchObject({ status: 'PLACED', payment_status: 'PENDING', total: 20.3, rider_id: null, customer_id: customer.id });
  const promisedMinutes = (Date.parse(order.promised_at!) - Date.parse(order.placed_at!)) / 60_000;
  expect(promisedMinutes).toBeGreaterThan(25);
  expect(promisedMinutes).toBeLessThan(45);
});

test('20 simultaneous requests with one key create one order', async () => {
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => place(key)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([201]));
  const ids = new Set(results.map((r) => r.json<Order>().id));
  expect(ids.size).toBe(1);
  expect(results.filter((r) => r.headers['idempotent-replayed'] !== 'true')).toHaveLength(1);
  const { rows } = await t.pool.query("SELECT 1 FROM order_events WHERE type = 'PLACED' AND order_id = ANY($1)", [[...ids]]);
  expect(rows).toHaveLength(1);
});

test('a key cannot be reused for a different order, but belongs only to its customer', async () => {
  const key = randomUUID();
  const first = (await place(key)).json<Order>();
  const changed = await place(key, { ...body(), items: [{ name: 'Idli', quantity: 1, price: 40 }] });
  expect([changed.statusCode, code(changed)]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
  const other = await place(key, body(), otherCustomer);
  expect(other.statusCode).toBe(201);
  expect(other.json<Order>().id).not.toBe(first.id);
});

test('a failed attempt does not use up the key', async () => {
  const key = randomUUID();
  const failed = await place(key, { ...body(), restaurant_id: randomUUID() });
  expect([failed.statusCode, code(failed)]).toEqual([404, 'RESTAURANT_NOT_FOUND']);
  expect((await place(key)).statusCode).toBe(201);
});

test('bad requests are refused', async () => {
  expect(code(await place(undefined))).toBe('VALIDATION_ERROR');
  expect(code(await place(randomUUID(), { ...body(), items: [] }))).toBe('VALIDATION_ERROR');
  expect(code(await place(randomUUID(), body(), restaurant))).toBe('FORBIDDEN');
  expect(code(await move(await newOrder(), 'COOKING', restaurant))).toBe('VALIDATION_ERROR');
  expect((await t.app.inject({ method: 'POST', url: '/api/orders', payload: body() })).statusCode).toBe(401);
});

test('only the people involved can see or change an order', async () => {
  const id = await newOrder();
  for (const actor of [customer, restaurant, admin]) expect((await read(id, actor)).statusCode).toBe(200);
  for (const actor of [otherCustomer, otherRestaurant, actors.riders[0]!]) {
    expect(code(await read(id, actor))).toBe('FORBIDDEN');
    expect(code(await move(id, 'CANCELLED', actor))).toBe('FORBIDDEN');
  }
  expect((await read(randomUUID(), admin)).statusCode).toBe(404);
  expect((await read('not-an-id', admin)).statusCode).toBe(400);
});

test('the full journey, from payment to delivery', async () => {
  const id = await newOrder();
  const rider = actors.riders[0]!;
  expect(code(await move(id, 'ACCEPTED', restaurant))).toBe('PAYMENT_REQUIRED');
  await pay(id);
  expect((await move(id, 'ACCEPTED', restaurant)).statusCode).toBe(200);
  expect((await move(id, 'READY', restaurant)).statusCode).toBe(200);
  await assign(id, rider);
  expect(code(await move(id, 'PICKED_UP', actors.riders[1]!))).toBe('FORBIDDEN');
  expect((await move(id, 'PICKED_UP', rider)).statusCode).toBe(200);
  expect(await load(rider)).toBe(1);

  const done = (await move(id, 'DELIVERED', rider)).json<Order>();
  expect(done.status).toBe('DELIVERED');
  for (const time of [done.accepted_at, done.ready_at, done.picked_up_at, done.delivered_at]) expect(time).not.toBeNull();
  expect(await load(rider)).toBe(0);
  const { rows } = await t.pool.query<{ type: string }>('SELECT type FROM order_events WHERE order_id = $1 ORDER BY id', [id]);
  expect(rows.map((r) => r.type)).toEqual(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']);
});

test('over HTTP, every status pair does what the table says', async () => {
  await Promise.all(
    ORDER_STATUSES.flatMap((from) =>
      ORDER_STATUSES.map(async (to) => {
        const id = await newOrder();
        await t.pool.query("UPDATE orders SET status = $2, payment_status = 'PAID' WHERE id = $1", [id, from]);
        // READY -> PICKED_UP also needs a rider, which the journey test covers.
        const expected = !TRANSITIONS[from][to] ? 'ILLEGAL_TRANSITION' : to === 'PICKED_UP' ? 'NO_RIDER_ASSIGNED' : 'ok';
        const res = await move(id, to, admin);
        const actual = res.statusCode === 200 ? 'ok' : code(res);
        expect(`${from} -> ${to}: ${actual}`).toBe(`${from} -> ${to}: ${expected}`);
        expect((await read(id, admin)).json<Order>().status).toBe(expected === 'ok' ? to : from);
      }),
    ),
  );
});

test('cancelling gives back the slot and marks a paid order for refund', async () => {
  const [assigned, offered] = [await newOrder(), await newOrder()];
  const [rider, offeredRider] = [actors.riders[2]!, actors.riders[3]!];
  await pay(assigned);
  await assign(assigned, rider);
  await t.pool.query("UPDATE orders SET status = 'READY' WHERE id = $1", [offered]);
  await t.pool.query('UPDATE riders SET load = load + 1 WHERE id = $1', [offeredRider.id]);
  await t.pool.query("INSERT INTO offers (order_id, rider_id, round, distance_m, expires_at) VALUES ($1, $2, 0, 1, now() + interval '30 seconds')", [
    offered, offeredRider.id,
  ]);

  expect((await move(assigned, 'CANCELLED', admin)).json<Order>()).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  expect((await move(offered, 'CANCELLED', admin)).json<Order>()).toMatchObject({ status: 'CANCELLED', payment_status: 'PENDING' });
  expect([await load(rider), await load(offeredRider)]).toEqual([0, 0]);
});

test('10 simultaneous deliveries count once', async () => {
  const id = await newOrder();
  const rider = actors.riders[4]!;
  await assign(id, rider, 'PICKED_UP');
  await assign(await newOrder(), rider, 'PICKED_UP');
  const results = await Promise.all(Array.from({ length: 10 }, () => move(id, 'DELIVERED', rider)));
  expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
  expect(await load(rider)).toBe(1);
});

test('when the restaurant accepts as the customer cancels, exactly one wins', async () => {
  const winners = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const id = await newOrder();
    await pay(id);
    const calls = [() => move(id, 'ACCEPTED', restaurant), () => move(id, 'CANCELLED', customer)];
    if (i % 2) calls.reverse();
    const results = await Promise.all(calls.map((c) => c()));
    const ok = results.filter((r) => r.statusCode === 200);
    expect(ok).toHaveLength(1);
    const status = ok[0]!.json<Order>().status;
    expect((await read(id, admin)).json<Order>().status).toBe(status);
    winners.add(status);
  }
  expect(winners.size).toBe(2); // otherwise the two were never really racing
});
