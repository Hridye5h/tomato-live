import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { snapshotPositions } from '../../src/modules/locations/snapshot.js';
import { LocationStore, OFFLINE_AFTER_MS, riderChannel } from '../../src/modules/locations/store.js';
import { createRedis } from '../../src/redis/client.js';
import { distanceMeters, type Point } from '../../src/shared/geo.js';
import { testConfig } from '../env.js';
import { type Actor, createActors, startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
let store: LocationStore;
let rider: Actor, otherRider: Actor, customer: Actor;

beforeAll(async () => {
  t = await startTestApp();
  store = new LocationStore(t.redis);
  const actors = await createActors(t, { riders: 2, customers: 1 });
  [rider, otherRider] = [actors.riders[0]!, actors.riders[1]!];
  customer = actors.customers[0]!;
});
afterAll(() => t.close());

// Test files share one Redis, so each test here works in its own empty patch of ocean.
let patch = 0;
const ocean = (): Point => ({ lat: -40, lng: -130 + patch++ });
const east = (from: Point, metres: number): Point => ({
  lat: from.lat,
  lng: from.lng + metres / (111_320 * Math.cos((from.lat * Math.PI) / 180)),
});
const ping = (id: string, as: Actor, payload: object) =>
  t.app.inject({ method: 'POST', url: `/api/riders/${id}/location`, headers: { authorization: `Bearer ${as.token}` }, payload });

test('a ping puts the rider on the map, and the next one moves them', async () => {
  const [first, second] = [ocean(), ocean()];
  const res = await ping(rider.id, rider, first);
  expect([res.statusCode, res.json()]).toEqual([202, { accepted: true }]);
  expect((await store.nearest(first, 1000, 10)).map((r) => r.riderId)).toEqual([rider.id]);

  await ping(rider.id, rider, { latitude: second.lat, longitude: second.lng });
  expect(await store.nearest(first, 1000, 10)).toEqual([]);
  expect((await store.nearest(second, 1000, 10)).map((r) => r.riderId)).toEqual([rider.id]);
});

test('only the rider can report their own position', async () => {
  const here = ocean();
  expect((await ping(rider.id, otherRider, here)).statusCode).toBe(403);
  expect((await ping(customer.id, customer, here)).statusCode).toBe(403);
  expect(await store.nearest(here, 1000, 10)).toEqual([]);
});

test.each([{}, { lat: 12 }, { lat: 91, lng: 0 }, { lat: 89, lng: 0 }, { lat: 0, lng: 181 }, { lat: '12', lng: 77 }])(
  'refuses the position %o',
  async (body) => {
    expect((await ping(rider.id, rider, body)).statusCode).toBe(400);
  },
);

test('riders come back nearest first, inside the radius, up to the limit', async () => {
  const center = ocean();
  const metres = [900, 100, 2900, 500, 3200, 1500];
  const ids: string[] = metres.map(() => randomUUID());
  await store.record(ids.map((riderId, i) => ({ riderId, point: east(center, metres[i]!) })));

  const found = await store.nearest(center, 3000, 10);
  expect(found.map((r) => metres[ids.indexOf(r.riderId)])).toEqual([100, 500, 900, 1500, 2900]);
  for (const r of found) {
    const expected = distanceMeters(center, east(center, metres[ids.indexOf(r.riderId)]!));
    expect(Math.abs(r.distanceM - expected)).toBeLessThan(expected * 0.01 + 1);
  }
  expect(await store.nearest(center, 3000, 2)).toHaveLength(2);
});

test('a rider goes offline after 60 seconds of silence, and comes back with a ping', async () => {
  const center = ocean();
  const now = Date.now();
  const [justInTime, silent] = [randomUUID(), randomUUID()];
  await store.record([{ riderId: justInTime, point: center }], now - OFFLINE_AFTER_MS + 1);
  await store.record([{ riderId: silent, point: center }], now - OFFLINE_AFTER_MS);
  expect((await store.nearest(center, 1000, 10, now)).map((r) => r.riderId)).toEqual([justInTime]);

  await store.record([{ riderId: silent, point: center }], now);
  expect(await store.nearest(center, 1000, 10, now)).toHaveLength(2);
});

test('silent riders nearby do not hide an online rider further away', async () => {
  const center = ocean();
  const silent = Array.from({ length: 20 }, () => ({ riderId: randomUUID(), point: center }));
  await store.record(silent, Date.now() - OFFLINE_AFTER_MS - 1);
  const online = randomUUID();
  await store.record([{ riderId: online, point: east(center, 800) }]);
  expect((await store.nearest(center, 1000, 5)).map((r) => r.riderId)).toEqual([online]);
});

test('a ping at the moment of going offline is never lost', { timeout: 20_000 }, async () => {
  const second = createRedis(testConfig.REDIS_URL, () => {});
  const sweeper = new LocationStore(second);
  const center = ocean();
  // A sweep has to land inside a ping to do harm, so each round aims at a random moment in a stream of pings.
  for (let round = 0; round < 150; round++) {
    const riders = Array.from({ length: 300 }, () => randomUUID());
    await store.record(riders.map((riderId) => ({ riderId, point: center })), Date.now() - OFFLINE_AFTER_MS - 1);

    const sweepAt = performance.now() + Math.random() * 12;
    const sweep = async () => {
      while (performance.now() < sweepAt) await setImmediate();
      await sweeper.removeSilent();
    };
    await Promise.all([sweep(), ...riders.map((riderId) => store.record([{ riderId, point: center }]))]);

    const found = await store.nearest(center, 1000, 1000);
    expect(found).toHaveLength(riders.length);
    await t.redis.zrem('riders:geo', riders);
    await t.redis.zrem('riders:seen', riders);
  }
  second.disconnect();
});

test('each ping is published for live tracking', async () => {
  const subscriber = createRedis(testConfig.REDIS_URL, () => {});
  await subscriber.subscribe(riderChannel(rider.id));
  const message = once(subscriber, 'message');
  const here = ocean();
  await ping(rider.id, rider, here);
  const [channel, payload] = (await message) as [string, string];
  subscriber.disconnect();
  expect(channel).toBe(riderChannel(rider.id));
  expect(JSON.parse(payload)).toEqual({ ...here, at: expect.any(Number) as number });
});

test('snapshots copy only changed positions to Postgres', async () => {
  const here = ocean();
  const since = Date.now() + 1000; // later than anything the other tests record now
  await store.record([{ riderId: rider.id, point: here }, { riderId: randomUUID(), point: here }], since);
  expect(await snapshotPositions(t.pool, store, since)).toBe(1); // the unknown rider is skipped
  const { rows } = await t.pool.query<{ last_lat: number; last_lng: number; last_seen_at: Date }>('SELECT * FROM riders WHERE id = $1', [rider.id]);
  expect(rows[0]).toMatchObject({ last_lat: here.lat, last_lng: here.lng });
  expect(rows[0]!.last_seen_at.getTime()).toBe(since);
  expect(await snapshotPositions(t.pool, store, since + 60_000)).toBe(0);
});

test('eval riders can be found at once, without pinging', async () => {
  const near = ocean();
  const res = await t.app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 25, near } });
  const ids = res.json<{ riders: Actor[] }>().riders.map((r) => r.id);
  const found = await store.nearest(near, 1100, 100);
  expect(found.map((r) => r.riderId).sort()).toEqual(ids.sort());
});
