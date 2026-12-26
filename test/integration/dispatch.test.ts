import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { createDispatchQueue } from '../../src/modules/dispatch/queue.js';
import type { Order } from '../../src/modules/orders/schemas.js';
import { Tokens } from '../../src/shared/auth.js';
import type { Point } from '../../src/shared/geo.js';
import { dispatchTestConfig as config } from '../env.js';
import { type Actor, brokenInvariants, contend, createActors, startTestApp, type TestApp } from '../harness.js';

let t: TestApp; // no worker and no jobs: each test decides what runs, and when
let admin: Actor;

beforeAll(async () => {
  t = await startTestApp(config);
  const id = randomUUID();
  admin = { id, token: await new Tokens(config.JWT_SECRET).sign({ id, role: 'admin' }) };
});
afterEach(async () => expect(await brokenInvariants(t.pool)).toEqual([]));
afterAll(() => t.close());

const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
const request = (app: TestApp, as: Actor, method: 'GET' | 'POST', url: string, payload?: object) =>
  app.app.inject({ method, url, headers: { authorization: `Bearer ${as.token}` }, ...(payload && { payload }) });
const answer = (rider: Actor, offerId: string, verb = 'accept', app = t) => request(app, rider, 'POST', `/api/riders/${rider.id}/offers/${offerId}/${verb}`);
const accept = (rider: Actor, offerId: string) => answer(rider, offerId);
const offersFor = async (rider: Actor, app = t) =>
  (await request(app, rider, 'GET', `/api/riders/${rider.id}/offers`)).json<{ offers: { offer_id: string; order_id: string }[] }>().offers;
const code = (res: { json: () => unknown }) => (res.json() as { error: { code: string } }).error.code;

// Each scenario happens in its own patch of ocean, out of reach of the other tests' riders.
let patch = 0;
interface Scene {
  riders: Actor[]; // nearest to the restaurant first
  restaurant: Actor;
  customer: Actor;
  place: () => Promise<string>; // an order waiting for a rider
}
async function scene(riderCount: number, capacity = 2, app = t): Promise<Scene> {
  const near: Point = { lat: -45, lng: -170 + patch++ };
  const actors = await createActors(app, { riders: riderCount, restaurants: 1, customers: 1, rider_capacity: capacity, near });
  const [restaurant, customer] = [actors.restaurants[0]!, actors.customers[0]!];
  await app.pool.query('UPDATE restaurants SET lat = $2, lng = $3 WHERE id = $1', [restaurant.id, near.lat, near.lng]);
  await app.store.record(actors.riders.map((r, i) => ({ riderId: r.id, point: { lat: near.lat + (i + 1) * 0.001, lng: near.lng } })));
  const place = async () => {
    const { rows } = await app.pool.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, items, total, drop_lat, drop_lng, promised_at, ready_at)
       VALUES ($1, $2, 'READY', 'PAID', '[]', 100, $3, $4, now(), clock_timestamp()) RETURNING id`,
      [customer.id, restaurant.id, near.lat, near.lng],
    );
    return rows[0]!.id;
  };
  return { riders: actors.riders, restaurant, customer, place };
}

const history = async (orderId: string) =>
  (await t.pool.query<{ id: string; rider_id: string; status: string }>('SELECT id, rider_id, status FROM offers WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
const timeUp = (offerId: string) => t.pool.query('UPDATE offers SET expires_at = clock_timestamp() WHERE id = $1', [offerId]);
const load = async (rider: Actor) => (await t.pool.query<{ load: number }>('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0]!.load;
const orderRow = async (id: string) =>
  (await t.pool.query<{ status: string; rider_id: string | null }>('SELECT status, rider_id FROM orders WHERE id = $1', [id])).rows[0]!;
async function offered(orderId: string): Promise<string> {
  expect(await t.dispatcher.offerNext(orderId)).toBe('offered');
  return (await history(orderId)).at(-1)!.id;
}

test('the nearest rider gets the offer, in the exact shape the brief gives', async () => {
  const { riders, place } = await scene(3);
  const orderId = await place();
  const offerId = await offered(orderId);
  const res = await request(t, riders[0]!, 'GET', `/api/riders/${riders[0]!.id}/offers`);
  expect(res.json()).toEqual({ offers: [{ offer_id: offerId, order_id: orderId }] });
  expect(await offersFor(riders[1]!)).toEqual([]);

  const accepted = await accept(riders[0]!, offerId);
  expect([accepted.statusCode, accepted.json()]).toEqual([200, { offer_id: offerId, order_id: orderId, rider_id: riders[0]!.id, status: 'ACCEPTED' }]);
  expect(await orderRow(orderId)).toEqual({ status: 'READY', rider_id: riders[0]!.id });
  expect(await offersFor(riders[0]!)).toEqual([]);
});

test('an offer can only be seen and answered by its own rider', async () => {
  const { riders, customer, place } = await scene(2);
  const offerId = await offered(await place());
  const [owner, other] = riders as [Actor, Actor];
  expect((await accept(other, offerId)).statusCode).toBe(403);
  expect((await request(t, other, 'POST', `/api/riders/${owner.id}/offers/${offerId}/accept`)).statusCode).toBe(403);
  expect((await request(t, other, 'GET', `/api/riders/${owner.id}/offers`)).statusCode).toBe(403);
  expect((await request(t, customer, 'GET', `/api/riders/${customer.id}/offers`)).statusCode).toBe(403);
  expect((await accept(owner, randomUUID())).statusCode).toBe(404);
});

test('parallel dispatches of one order make one offer', async () => {
  const { riders, place } = await scene(5);
  const orderId = await place();
  // All of them have chosen a rider and are waiting for the order before the first may go on.
  const results = await contend(t.pool, orderId, times(8, () => () => t.dispatcher.offerNext(orderId)));
  expect(results.filter((r) => r === 'offered')).toHaveLength(1);
  expect(results.filter((r) => r === 'not_waiting')).toHaveLength(7);
  expect((await Promise.all(riders.map(load))).reduce((a, b) => a + b)).toBe(1);
});

test('an order cancelled while a rider is being chosen is not offered', async () => {
  const { riders, place } = await scene(1);
  const orderId = await place();
  const results: unknown[] = await contend<unknown>(t.pool, orderId, [
    () => request(t, admin, 'POST', `/api/orders/${orderId}/status`, { status: 'CANCELLED' }),
    () => t.dispatcher.offerNext(orderId),
  ]);
  expect(results[1]).toBe('not_waiting');
  expect(await load(riders[0]!)).toBe(0);
});

test('50 parallel accepts of one offer assign it once', async () => {
  const { riders, place } = await scene(1);
  const orderId = await place();
  const offerId = await offered(orderId);
  const results = await Promise.all(times(50, () => accept(riders[0]!, offerId)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([200]));
  expect(await load(riders[0]!)).toBe(1);
  const { rowCount } = await t.pool.query("SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'ASSIGNED'", [orderId]);
  expect(rowCount).toBe(1);
});

test('a rider is never offered more than they can carry, and a freed slot is used', async () => {
  const { riders, place } = await scene(1, 2);
  const rider = riders[0]!;
  const orders = await Promise.all(times(10, place));
  const results = await Promise.all(orders.map((id) => t.dispatcher.offerNext(id)));
  expect(results.filter((r) => r === 'offered')).toHaveLength(2);
  expect(results.filter((r) => r === 'no_rider')).toHaveLength(8);

  const held = await offersFor(rider);
  await Promise.all(held.map((o) => accept(rider, o.offer_id)));
  await t.dispatcher.recover();
  expect([await load(rider), await offersFor(rider)]).toEqual([2, []]);

  for (const status of ['PICKED_UP', 'DELIVERED']) {
    expect((await request(t, rider, 'POST', `/api/orders/${held[0]!.order_id}/status`, { status })).statusCode).toBe(200);
  }
  await t.dispatcher.recover();
  expect(await offersFor(rider)).toHaveLength(1);
});

test('a burst of 60 orders fills 30 riders exactly', async () => {
  const { riders, place } = await scene(30, 2);
  const orders = await Promise.all(times(60, place));
  expect(new Set(await Promise.all(orders.map((id) => t.dispatcher.offerNext(id))))).toEqual(new Set(['offered']));
  expect(await Promise.all(riders.map(load))).toEqual(times(30, () => 2));
});

test('accepting after the time is up is refused, even if no timer has run', async () => {
  const { riders, place } = await scene(1);
  const orderId = await place();
  const offerId = await offered(orderId);
  await timeUp(offerId);
  expect(await offersFor(riders[0]!)).toEqual([]);
  const res = await accept(riders[0]!, offerId);
  expect([res.statusCode, code(res)]).toEqual([410, 'OFFER_EXPIRED']);
  expect((await orderRow(orderId)).rider_id).toBeNull();
});

test('an accept that runs out of time while waiting for the lock is refused', async () => {
  const { riders, place } = await scene(2);
  const orderId = await place();
  const offerId = await offered(orderId);
  const [res] = await contend(t.pool, orderId, [() => accept(riders[0]!, offerId)], () => timeUp(offerId));
  expect(res!.statusCode).toBe(410);
  await t.dispatcher.expire(offerId);
  expect((await history(orderId)).map((o) => o.status)).toEqual(['EXPIRED', 'OFFERED']);
  expect(await load(riders[0]!)).toBe(0);
});

test('when accept and the timer meet at the deadline, exactly one wins', async () => {
  const { riders, place } = await scene(1, 1);
  const rider = riders[0]!;
  for (let i = 0; i < 40; i++) {
    const orderId = await place();
    const offerId = await offered(orderId);
    await t.pool.query("UPDATE offers SET expires_at = clock_timestamp() + interval '4 ms' WHERE id = $1", [offerId]);
    await sleep(Math.random() * 6);
    const [accepted] = await Promise.all([accept(rider, offerId), t.dispatcher.expire(offerId)]);
    const { rider_id } = await orderRow(orderId);
    expect([200, 410]).toContain(accepted.statusCode);
    expect(rider_id).toBe(accepted.statusCode === 200 ? rider.id : null);
    expect((await request(t, admin, 'POST', `/api/orders/${orderId}/status`, { status: 'CANCELLED' })).statusCode).toBe(200);
    expect(await load(rider)).toBe(0);
  }
});

test.each(['accept', 'cancel'])('accept and cancel together: the first one wins (%s)', async (first) => {
  const { riders, place } = await scene(1);
  const orderId = await place();
  const offerId = await offered(orderId);
  const calls = [() => accept(riders[0]!, offerId), () => request(t, admin, 'POST', `/api/orders/${orderId}/status`, { status: 'CANCELLED' })];
  if (first === 'cancel') calls.reverse();
  const results = await contend(t.pool, orderId, calls);
  // An accepted order can still be cancelled, but a cancelled one cannot be accepted.
  expect(results.map((r) => r.statusCode)).toEqual(first === 'accept' ? [200, 200] : [200, 409]);
  expect((await orderRow(orderId)).status).toBe('CANCELLED');
  expect(await load(riders[0]!)).toBe(0);
});

test('an unanswered offer moves to the next rider, and comes round again after everyone has had a turn', async () => {
  const { riders, place } = await scene(3);
  const orderId = await place();
  let offerId = await offered(orderId);
  for (let i = 0; i < 4; i++) {
    await timeUp(offerId);
    await t.dispatcher.expire(offerId);
    offerId = (await history(orderId)).at(-1)!.id;
  }
  const [a, b, c] = riders.map((r) => r.id);
  expect((await history(orderId)).map((o) => o.rider_id)).toEqual([a, b, c, a, b]);
});

test('the timer does nothing before the deadline or after an answer', async () => {
  const { riders, place } = await scene(2);
  const orderId = await place();
  const offerId = await offered(orderId);
  await t.dispatcher.expire(offerId);
  expect((await history(orderId)).map((o) => o.status)).toEqual(['OFFERED']);
  await accept(riders[0]!, offerId);
  await timeUp(offerId);
  await t.dispatcher.expire(offerId);
  expect((await history(orderId)).map((o) => o.status)).toEqual(['ACCEPTED']);
});

test('a declined order goes to the next rider, not back to the one who declined', async () => {
  const { riders, place } = await scene(2, 1);
  const orderId = await place();
  const first = await offered(orderId);
  expect((await answer(riders[0]!, first, 'decline')).statusCode).toBe(200);
  expect((await answer(riders[0]!, first, 'decline')).statusCode).toBe(200); // a repeat is harmless
  expect(code(await accept(riders[0]!, first))).toBe('OFFER_NOT_OPEN');
  const second = await offered(orderId);
  expect((await history(orderId)).at(-1)!.rider_id).toBe(riders[1]!.id);

  await answer(riders[1]!, second, 'decline');
  expect(await t.dispatcher.offerNext(orderId)).toBe('no_rider');
  await t.pool.query("UPDATE offers SET responded_at = responded_at - interval '31 seconds' WHERE id = $1", [first]);
  await offered(orderId);
  expect((await history(orderId)).at(-1)!.rider_id).toBe(riders[0]!.id);
});

test('recovery finds lost work in Postgres, even when several instances recover at once', async () => {
  const { riders, place } = await scene(2);
  const neverQueued = await place();
  const timerLost = await place();
  await timeUp(await offered(timerLost));
  await Promise.all(times(4, () => t.dispatcher.recover()));
  expect((await history(neverQueued)).map((o) => o.status)).toEqual(['OFFERED']);
  expect((await history(timerLost)).map((o) => [o.rider_id, o.status])).toEqual([[riders[0]!.id, 'EXPIRED'], [riders[1]!.id, 'OFFERED']]);
});

test('with a real queue: ready to offered, on to the next rider by timer, and on again after Redis is emptied', { timeout: 20_000 }, async () => {
  const queue = createDispatchQueue(config.REDIS_URL, pino({ level: 'silent' }));
  const live = await startTestApp(config, { jobs: queue.jobs, offerSeconds: 1 });
  const stopWorker = queue.startWorker(live.dispatcher);
  try {
    const { riders, restaurant, customer } = await scene(2, 2, live);
    const readyOrder = async () => {
      const headers = { authorization: `Bearer ${customer.token}`, 'idempotency-key': randomUUID() };
      const payload = { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 1, price: 80 }] };
      const { id } = (await live.app.inject({ method: 'POST', url: '/api/orders', headers, payload })).json<Order>();
      await request(live, customer, 'POST', `/api/payments/mock/${id}/pay`);
      for (const status of ['ACCEPTED', 'READY']) expect((await request(live, restaurant, 'POST', `/api/orders/${id}/status`, { status })).statusCode).toBe(200);
      return id;
    };
    const waitForOffer = (rider: Actor, timeout: number) =>
      vi.waitFor(async () => { const [offer] = await offersFor(rider, live); expect(offer).toBeDefined(); return offer!; }, { timeout, interval: 20 });

    // Nothing calls recover() here, so only the queue can move this order along.
    const first = await readyOrder();
    await waitForOffer(riders[0]!, 900);
    const second = await waitForOffer(riders[1]!, 5_000);
    expect(second.order_id).toBe(first);
    expect((await answer(riders[1]!, second.offer_id, 'accept', live)).statusCode).toBe(200);

    const lost = await readyOrder();
    await waitForOffer(riders[0]!, 900);
    await live.redis.flushdb(); // the timer job and every position are gone
    await sleep(1_100);
    await live.store.record(riders.map((r) => ({ riderId: r.id, point: { lat: -45, lng: -170 + patch - 1 } })));
    await live.dispatcher.recover();
    expect((await history(lost)).map((o) => o.status)).toEqual(['EXPIRED', 'OFFERED']);

    // The worker carries on with new orders after losing its data.
    const after = await readyOrder();
    await vi.waitFor(async () => expect(await history(after)).not.toHaveLength(0), { timeout: 8_000 });
  } finally {
    await stopWorker();
    await queue.close();
    await live.close();
  }
});

test('an unreachable queue neither fails nor delays the caller', async () => {
  const queue = createDispatchQueue('redis://127.0.0.1:1/0', pino({ level: 'silent' }));
  queue.jobs.offer(randomUUID());
  await sleep(100);
  await queue.close();
});

test('hundreds of older orders that nobody can take do not hold up a newer one', async () => {
  const stranded = await scene(0);
  const { rows } = await t.pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, status, payment_status, items, total, drop_lat, drop_lng, promised_at, ready_at)
     SELECT $1, $2, 'READY', 'PAID', '[]', 100, 0, 0, now(), now() - interval '1 day' FROM generate_series(1, 510) RETURNING id`,
    [stranded.customer.id, stranded.restaurant.id],
  );
  const orderId = await (await scene(1)).place();
  try {
    for (let pass = 0; pass < 3; pass++) await t.dispatcher.recover();
    expect((await history(orderId)).map((o) => o.status)).toEqual(['OFFERED']);
  } finally {
    await t.pool.query("UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)", [rows.map((r) => r.id)]);
  }
});
