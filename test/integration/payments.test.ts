import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Order } from '../../src/modules/orders/schemas.js';
import { signPayload } from '../../src/modules/payments/signature.js';
import { testConfig } from '../env.js';
import { type Actor, contend, createActors, startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
let customer: Actor, otherCustomer: Actor, restaurant: Actor;

beforeAll(async () => {
  t = await startTestApp();
  const actors = await createActors(t, { restaurants: 1, customers: 2 });
  [customer, otherCustomer] = actors.customers as [Actor, Actor];
  restaurant = actors.restaurants[0]!;
});
afterAll(() => t.close());

const auth = (actor: Actor) => ({ authorization: `Bearer ${actor.token}` });
const code = (res: { json: () => unknown }) => (res.json() as { error: { code: string } }).error.code;

async function newOrder(): Promise<Order> {
  const res = await t.app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(customer), 'idempotency-key': randomUUID() },
    payload: { restaurant_id: restaurant.id, items: [{ name: 'Tea', quantity: 3, price: 0.1 }, { name: 'Bun', price: 20 }] },
  });
  return res.json<Order>();
}
const read = async (id: string) => (await t.app.inject({ url: `/api/orders/${id}`, headers: auth(customer) })).json<Order>();
const move = (id: string, status: string, as: Actor) =>
  t.app.inject({ method: 'POST', url: `/api/orders/${id}/status`, headers: auth(as), payload: { status } });

const paid = (order: Order, change: { id?: string; amount?: number } = {}) => ({
  id: change.id ?? `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: order.id, amount: change.amount ?? order.total },
});

interface SendOptions {
  secret?: string;
  signedAt?: number;
  contentType?: string;
  on?: TestApp;
}
function send(event: unknown, { secret = testConfig.PAYMENT_WEBHOOK_SECRET, signedAt, contentType = 'application/json', on = t }: SendOptions = {}) {
  const payload = Buffer.from(typeof event === 'string' ? event : JSON.stringify(event));
  const headers = { 'content-type': contentType, 'x-signature': signPayload(secret, payload, signedAt) };
  return on.app.inject({ method: 'POST', url: '/api/payments/webhook', headers, payload });
}
const events = async (orderId: string, type: string) =>
  (await t.pool.query('SELECT 1 FROM order_events WHERE order_id = $1 AND type = $2', [orderId, type])).rows.length;

test('a payment marks the order paid, and only then can the restaurant accept it', async () => {
  const order = await newOrder();
  expect(code(await move(order.id, 'ACCEPTED', restaurant))).toBe('PAYMENT_REQUIRED');
  const res = await send(paid(order));
  expect([res.statusCode, res.json()]).toEqual([200, { received: true, duplicate: false }]);

  const after = await read(order.id);
  expect(after).toMatchObject({ status: 'PLACED', payment_status: 'PAID' });
  expect(after.paid_at).not.toBeNull();
  expect((await move(order.id, 'ACCEPTED', restaurant)).statusCode).toBe(200);
});

test('forged, stale and unsigned events change nothing', async () => {
  const order = await newOrder();
  const event = paid(order);
  expect(code(await send(event, { secret: 'not-the-secret' }))).toBe('INVALID_SIGNATURE');
  expect(code(await send(event, { signedAt: Date.now() - 10 * 60_000 }))).toBe('SIGNATURE_EXPIRED');
  const unsigned = await t.app.inject({ method: 'POST', url: '/api/payments/webhook', payload: event });
  expect([unsigned.statusCode, code(unsigned)]).toEqual([401, 'INVALID_SIGNATURE']);
  const empty = await t.app.inject({ method: 'POST', url: '/api/payments/webhook' });
  expect(empty.statusCode).toBe(401);
  expect((await read(order.id)).payment_status).toBe('PENDING');
  // The refused attempts did not use up the event id.
  expect((await send(event)).json()).toEqual({ received: true, duplicate: false });
});

test('10 copies of one event at once are applied once', async () => {
  const order = await newOrder();
  const event = paid(order);
  const results = await Promise.all(Array.from({ length: 10 }, () => send(event)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([200]));
  expect(results.filter((r) => !r.json<{ duplicate: boolean }>().duplicate)).toHaveLength(1);
  expect([await events(order.id, 'PAID'), await events(order.id, 'EXTRA_PAYMENT')]).toEqual([1, 0]);
});

test('an event replayed for another order does not pay for it', async () => {
  const [first, second] = [await newOrder(), await newOrder()];
  const event = paid(first);
  await send(event);
  expect((await send(paid(second, { id: event.id }))).json()).toEqual({ received: true, duplicate: true });
  expect((await read(second.id)).payment_status).toBe('PENDING');
});

test('a second, separate payment is recorded without disturbing the order', async () => {
  const order = await newOrder();
  await send(paid(order));
  expect((await send(paid(order))).statusCode).toBe(200);
  expect((await read(order.id)).payment_status).toBe('PAID');
  expect([await events(order.id, 'PAID'), await events(order.id, 'EXTRA_PAYMENT')]).toEqual([1, 1]);
});

test('a wrong amount is refused, and a corrected event with the same id still works', async () => {
  const order = await newOrder();
  const id = `evt_${randomUUID()}`;
  const wrong = await send(paid(order, { id, amount: order.total - 0.01 }));
  expect([wrong.statusCode, code(wrong)]).toEqual([422, 'AMOUNT_MISMATCH']);
  expect((await read(order.id)).payment_status).toBe('PENDING');
  expect((await send(paid(order, { id }))).json()).toEqual({ received: true, duplicate: false });
});

test('signed but unusable events', async () => {
  const order = await newOrder();
  expect(code(await send({ ...paid(order), data: { order_id: randomUUID(), amount: 1 } }))).toBe('ORDER_NOT_FOUND');
  expect(code(await send('{not json'))).toBe('BAD_REQUEST');
  expect(code(await send({ type: 'payment.succeeded' }))).toBe('VALIDATION_ERROR');
  expect(code(await send('null'))).toBe('VALIDATION_ERROR');
  expect((await send({ id: 'evt_x', type: 'payment.failed', data: {} })).statusCode).toBe(200);
  expect((await read(order.id)).payment_status).toBe('PENDING');
});

test('the content type does not matter, only the signed bytes', async () => {
  expect((await send(paid(await newOrder()), { contentType: 'text/plain' })).statusCode).toBe(200);
});

test.each(['payment first', 'cancel first'])('paying as the customer cancels ends cancelled, with a refund due (%s)', async (first) => {
  const order = await newOrder();
  const calls = [() => send(paid(order)), () => move(order.id, 'CANCELLED', customer)];
  if (first === 'cancel first') calls.reverse();
  const results = await contend(t.pool, order.id, calls);
  expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(await read(order.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUND_DUE' });
  // A payment that arrives after the cancellation never makes the order PAID, even briefly.
  expect(await events(order.id, 'PAID')).toBe(first === 'payment first' ? 1 : 0);
});

test('the mock provider pays through the real webhook, once, and only for your own order', async () => {
  const order = await newOrder();
  const pay = (as: Actor) => t.app.inject({ method: 'POST', url: `/api/payments/mock/${order.id}/pay`, headers: auth(as) });
  expect(code(await pay(otherCustomer))).toBe('FORBIDDEN');
  const res = await pay(customer);
  expect([res.statusCode, res.json<{ payment_status: string }>().payment_status]).toEqual([200, 'PAID']);
  expect(code(await pay(customer))).toBe('NOT_PAYABLE');
});

test('settings: automatic acceptance, and the mock provider switched off', async () => {
  const other = await startTestApp({ AUTO_ACCEPT_ON_PAYMENT: true, MOCK_PAYMENTS_ENABLED: false });
  const order = await newOrder();
  await send(paid(order), { on: other });
  const mock = await other.app.inject({ method: 'POST', url: `/api/payments/mock/${order.id}/pay`, headers: auth(customer) });
  await other.close();
  const after = await read(order.id);
  expect(after).toMatchObject({ status: 'ACCEPTED', payment_status: 'PAID' });
  expect(after.accepted_at).not.toBeNull();
  expect(mock.statusCode).toBe(404);
});
