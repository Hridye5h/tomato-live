import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect as openSocket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { riderChannel, type Position } from '../../src/modules/locations/store.js';
import type { Order } from '../../src/modules/orders/schemas.js';
import { loadOrder } from '../../src/modules/orders/service.js';
import type { TrackingFeed } from '../../src/modules/tracking/feed.js';
import { OrderStream, type trackingState } from '../../src/modules/tracking/stream.js';
import { Tokens } from '../../src/shared/auth.js';
import type { Point } from '../../src/shared/geo.js';
import { testConfig } from '../env.js';
import { type Actor, createActors, startTestApp, type TestApp } from '../harness.js';

type State = ReturnType<typeof trackingState>;
interface Client {
  events: { event: string; data: State }[];
  ended: Promise<void>;
  leave: () => void;
}

let t: TestApp;
let base: string;
let rider: Actor, restaurant: Actor, customer: Actor, stranger: Actor;
const near: Point = { lat: -20, lng: -120 }; // away from other tests' riders
const logger = pino({ level: 'silent' });

beforeAll(async () => {
  t = await startTestApp();
  base = await t.app.listen({ port: 0, host: '127.0.0.1' });
  const actors = await createActors(t, { riders: 1, restaurants: 1, customers: 2, rider_capacity: 10, near });
  rider = actors.riders[0]!;
  restaurant = actors.restaurants[0]!;
  [customer, stranger] = actors.customers as [Actor, Actor];
});
afterAll(() => t.close());

const connect = (id: string, as: Actor | null, query = '', signal?: AbortSignal) =>
  fetch(`${base}/api/orders/${id}/track${query}`, { ...(signal && { signal }), headers: as ? { authorization: `Bearer ${as.token}` } : {} });

/** Follows a stream the way a client would, over a real connection. */
async function follow(id: string, as: Actor = customer): Promise<Client> {
  const abort = new AbortController();
  const res = await connect(id, as, '', abort.signal);
  expect([res.status, res.headers.get('content-type')]).toEqual([200, 'text/event-stream']);
  const events: Client['events'] = [];
  const read = async () => {
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) {
      text += decoder.decode(chunk as Uint8Array, { stream: true });
      const parts = text.split('\n\n');
      text = parts.pop()!;
      for (const part of parts) {
        const [, event, data] = /^event: (\w+)\ndata: (.*)$/.exec(part)!;
        events.push({ event: event!, data: JSON.parse(data!) as State });
      }
    }
  };
  const ended = read().catch((err: Error) => { if (err.name !== 'AbortError') throw err; });
  await vi.waitFor(() => expect(events).not.toHaveLength(0));
  return { events, ended, leave: () => abort.abort() };
}

const post = async (as: Actor, url: string, payload: object = {}, headers = {}) => {
  const res = await t.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${as.token}`, ...headers }, payload });
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res;
};
const place = async () =>
  (await post(customer, '/api/orders', { restaurant_id: restaurant.id, items: [{ name: 'Dosa' }], drop: { lat: -20.02, lng: -120 } }, { 'idempotency-key': randomUUID() })).json<Order>().id;
const move = (id: string, status: string, as: Actor) => post(as, `/api/orders/${id}/status`, { status });
const ping = (point: Point) => post(rider, `/api/riders/${rider.id}/location`, point);
async function toReady(id: string) {
  await post(customer, `/api/payments/mock/${id}/pay`);
  await move(id, 'ACCEPTED', restaurant);
  await move(id, 'READY', restaurant);
}
async function assign(id: string) {
  await ping(near);
  expect(await t.dispatcher.offerNext(id)).toBe('offered');
  const { rows } = await t.pool.query<{ id: string }>("SELECT id FROM offers WHERE order_id = $1 AND status = 'OFFERED'", [id]);
  await post(rider, `/api/riders/${rider.id}/offers/${rows[0]!.id}/accept`);
}
async function admin(): Promise<Actor> {
  const id = randomUUID();
  return { id, token: await new Tokens(testConfig.JWT_SECRET).sign({ id, role: 'admin' }) };
}
const subscribers = async () => (await t.redis.pubsub('NUMSUB', riderChannel(rider.id)))[1];

test('a client sees every step in order, however fast they come, and the stream ends on delivery', async () => {
  const id = await place();
  const client = await follow(id);
  expect(client.events[0]).toMatchObject({ event: 'snapshot', data: { order_id: id, status: 'PLACED', rider_id: null, location: null } });
  await toReady(id);
  await assign(id);
  await move(id, 'PICKED_UP', rider);
  await move(id, 'DELIVERED', rider);
  await client.ended;

  const steps = client.events.filter((e) => e.event === 'status').map((e) => [e.data.status, e.data.rider_id !== null]);
  expect(steps).toEqual([['ACCEPTED', false], ['READY', false], ['READY', true], ['PICKED_UP', true], ['DELIVERED', true]]);
  expect(client.events.at(-1)!.data).toMatchObject({ status: 'DELIVERED', eta_seconds: 0, location: null });
});

test('pings arrive as location events, and the arrival time falls as the rider approaches', async () => {
  const id = await place();
  await toReady(id);
  await assign(id);
  await move(id, 'PICKED_UP', rider);
  const client = await follow(id);
  for (const lat of [-20.005, -20.01, -20.015]) {
    const seen = client.events.length;
    await ping({ lat, lng: -120 });
    await vi.waitFor(() => expect(client.events.length).toBeGreaterThan(seen), { timeout: 1000 });
    expect(client.events.at(-1)).toMatchObject({ event: 'location', data: { status: 'PICKED_UP', location: { lat, lng: -120 } } });
  }
  const etas = client.events.map((e) => e.data.eta_seconds!);
  expect(etas.length).toBeGreaterThanOrEqual(4);
  for (let i = 1; i < etas.length; i++) expect(etas[i]!).toBeLessThanOrEqual(etas[i - 1]!);
  expect(etas.at(-1)!).toBeLessThan(etas[0]! / 3);

  // Someone who connects late starts from the current position, and an ended order still gives its result.
  const late = await follow(id, restaurant);
  expect(late.events[0]!.data.location).toMatchObject({ lat: -20.015 });
  late.leave();
  await move(id, 'DELIVERED', rider);
  await client.ended;
  const after = await follow(id);
  await after.ended;
  expect(after.events.map((e) => [e.event, e.data.status])).toEqual([['snapshot', 'DELIVERED']]);
});

test('a change made while a client is connecting is never missed', async () => {
  await Promise.all(Array.from({ length: 30 }, async (_, i) => {
    const id = await place();
    const [client] = await Promise.all([follow(id), sleep(i % 10).then(() => move(id, 'CANCELLED', customer))]);
    await client.ended; // a missed change would leave this open until the 15-second refresh
    expect(client.events.at(-1)!.data).toMatchObject({ status: 'CANCELLED', eta_seconds: null });
  }));
});

test('only people involved in the order can follow it', async () => {
  const id = await place();
  const status = async (res: Promise<Response>) => { const r = await res; await r.body?.cancel(); return r.status; };
  expect(await status(connect(id, null))).toBe(401);
  expect(await status(connect(id, null, '?token=wrong'))).toBe(401);
  expect(await status(connect(id, stranger))).toBe(403);
  expect(await status(connect(id, rider))).toBe(403); // not assigned to it
  expect(await status(connect(randomUUID(), customer))).toBe(404);
  expect(await status(connect(id, null, `?token=${customer.token}`))).toBe(200);
  expect((await fetch(`${base}/api/orders/${id}/track`, { method: 'HEAD', headers: { authorization: `Bearer ${customer.token}` } })).status).toBe(404);
});

test('clients of one rider share a subscription, and it is dropped when the last one leaves', async () => {
  const id = await place();
  await toReady(id);
  await assign(id);
  const clients = await Promise.all([follow(id), follow(id), follow(id, restaurant)]);
  await vi.waitFor(async () => expect(await subscribers()).toBe(1));
  clients[0].leave();
  clients[1].leave();
  await sleep(100);
  expect(await subscribers()).toBe(1);
  await ping({ lat: -20.001, lng: -120 });
  await vi.waitFor(() => expect(clients[2].events.at(-1)!.event).toBe('location'));
  clients[2].leave();
  await vi.waitFor(async () => expect(await subscribers()).toBe(0));
});

test('the Postgres listener reconnects after losing its connection', async () => {
  const name = `listener_${randomUUID().slice(0, 8)}`;
  const own = await startTestApp({ DATABASE_URL: `${testConfig.DATABASE_URL}?application_name=${name}` });
  const listening = async () =>
    (await t.pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND query LIKE 'LISTEN%'", [name])).rows.map((r) => r.pid);
  const [before] = await listening();
  await t.pool.query('SELECT pg_terminate_backend($1)', [before]);
  await vi.waitFor(async () => { const now = await listening(); expect(now).toHaveLength(1); expect(now[0]).not.toBe(before); }, { timeout: 5000 });
  await own.close();
});

/** A feed that says only what the test tells it to. */
function fakeFeed() {
  const say = { order: null as unknown as (type: string) => void, position: null as unknown as (position: Position) => void };
  const feed = {
    onOrder: (_id: string, listener: typeof say.order) => { say.order = listener; return () => {}; },
    onRider: (_id: string, listener: typeof say.position) => { say.position = listener; return { off: () => {}, ready: Promise.resolve() }; },
  } as unknown as TrackingFeed;
  return { feed, say };
}

test('news that is older than the snapshot is ignored', async () => {
  const id = await place();
  await toReady(id);
  const { feed, say } = fakeFeed();
  const stream = new OrderStream({ pool: t.pool, store: t.store, feed, logger }, await loadOrder(t.pool, id));
  let text = '';
  stream.output.on('data', (chunk: Buffer) => (text += chunk.toString()));
  await vi.waitFor(() => expect(text).toContain('READY'));
  for (const type of ['ACCEPTED', 'READY']) say.order(type);
  await move(id, 'CANCELLED', await admin());
  say.order('CANCELLED');
  await once(stream.output, 'end');
  expect([...text.matchAll(/"status":"(\w+)"/g)].map((m) => m[1])).toEqual(['READY', 'CANCELLED']);
});

test('a change whose announcement was lost still arrives with the next refresh', async () => {
  const id = await place();
  const stream = new OrderStream({ pool: t.pool, store: t.store, feed: fakeFeed().feed, logger, refreshEveryMs: 50 }, await loadOrder(t.pool, id));
  let text = '';
  stream.output.on('data', (chunk: Buffer) => (text += chunk.toString()));
  await vi.waitFor(() => expect(text).toContain('PLACED'));
  await move(id, 'CANCELLED', customer);
  await vi.waitFor(() => expect(text).toMatch(/event: status\ndata: .*CANCELLED/));
});

test('a client that stops reading skips positions instead of filling memory', async () => {
  const id = await place();
  await toReady(id);
  await assign(id);
  const { feed, say } = fakeFeed();
  const stream = new OrderStream({ pool: t.pool, store: t.store, feed, logger }, await loadOrder(t.pool, id));
  const buffered = () => stream.output.readableLength + stream.output.writableLength;
  await vi.waitFor(() => expect(buffered()).toBeGreaterThan(0));
  const start = Date.now() + 1000;
  for (let i = 0; i < 20_000; i++) say.position({ ...near, at: start + i });
  expect(buffered()).toBeLessThan(200_000);
  stream.end();
});

test('the server can shut down while clients are connected, or have connected and said nothing', async () => {
  const own = await startTestApp();
  const url = await own.app.listen({ port: 0, host: '127.0.0.1' });
  const id = await place();
  const res = await fetch(`${url}/api/orders/${id}/track`, { headers: { authorization: `Bearer ${customer.token}` } });
  const text = res.text();
  const silent = openSocket(Number(new URL(url).port), '127.0.0.1');
  silent.on('error', () => {}); // being cut off is expected
  await once(silent, 'connect');
  await sleep(50);
  const started = Date.now();
  await own.close();
  expect(Date.now() - started).toBeLessThan(2000);
  expect(await text).toContain('event: snapshot');
});
