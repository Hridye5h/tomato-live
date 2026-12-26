import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { Order } from '../../src/modules/orders/schemas.js';
import { Tokens } from '../../src/shared/auth.js';
import { testConfig } from '../env.js';
import { type Actor, createActors, startTestApp, type TestApp } from '../harness.js';

interface ModelRequest { tools: { name: string; input_schema: { properties?: object } }[]; messages: { role: string; content: unknown }[] }
type Reply = { content: object[]; stop_reason: string } | 'error' | 'hang';

// Stands in for Claude, so the real SDK and tool loop run without a key and the model can be made to lie.
let model: Server;
let requests: ModelRequest[] = [];
let script: Reply[] = [];

let t: TestApp, plain: TestApp; // with a model, and without one
let customer: Actor, stranger: Actor, restaurant: Actor, admin: Actor;

beforeAll(async () => {
  model = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      requests.push(JSON.parse(body) as ModelRequest);
      const reply = script.shift() ?? 'error';
      if (reply === 'hang') return;
      res.setHeader('content-type', 'application/json');
      if (reply === 'error') return res.writeHead(500).end('{"type":"error","error":{"type":"api_error","message":"down"}}');
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, ...reply }));
    });
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${(model.address() as AddressInfo).port}`;
  t = await startTestApp({}, { agent: { client: new Anthropic({ apiKey: 'test', baseURL, maxRetries: 0 }), model: 'm', timeoutMs: 1_000 } });
  plain = await startTestApp();
  const actors = await createActors(t, { restaurants: 1, customers: 2 });
  [customer, stranger] = actors.customers as [Actor, Actor];
  restaurant = actors.restaurants[0]!;
  const id = randomUUID();
  admin = { id, token: await new Tokens(testConfig.JWT_SECRET).sign({ id, role: 'admin' }) };
});
afterAll(async () => {
  await Promise.all([t.close(), plain.close()]);
  model.closeAllConnections();
  model.close();
});
beforeEach(() => { requests = []; script = []; });

const call = (...names: string[]): Reply => ({ stop_reason: 'tool_use', content: names.map((name, i) => ({ type: 'tool_use', id: `toolu_${i}`, name, input: {} })) });
const say = (status: string, answer: string): Reply => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ status, answer }) }] });

const post = (app: TestApp, as: Actor, url: string, payload: object, headers = {}) =>
  app.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${as.token}`, ...headers }, payload });
interface Answer { order_id: string; answer: string; status: string; eta_seconds: number | null; is_late: boolean; late_by_minutes: number; delay_reason: string; source: string }
const ask = async (question: string, order_id?: string, as = customer, app = t) => {
  const res = await post(app, as, '/api/support/ask', { question, ...(order_id && { order_id }) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Answer>();
};
async function place(as = customer): Promise<string> {
  const res = await post(t, as, '/api/orders', { restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 2 }] }, { 'idempotency-key': randomUUID() });
  return res.json<Order>().id;
}
/** An order the kitchen has had for an hour. */
async function lateOrder(): Promise<string> {
  const id = await place();
  await t.pool.query(
    `UPDATE orders SET status = 'ACCEPTED', payment_status = 'PAID', placed_at = now() - interval '61 min', paid_at = now() - interval '61 min',
       accepted_at = now() - interval '60 min', promised_at = now() - interval '25 min' WHERE id = $1`,
    [id],
  );
  return id;
}

test('answers from tool results, and the facts beside the answer come from the database', async () => {
  const id = await lateOrder();
  script = [call('get_order_status', 'get_delay_reason'), say('ACCEPTED', 'Sorry, your order is running late because the kitchen took longer than planned.')];
  const answer = await ask('why is it late?', id);
  expect(answer).toMatchObject({ order_id: id, source: 'ai', status: 'ACCEPTED', is_late: true, delay_reason: 'KITCHEN_DELAY' });
  expect(answer.answer).toContain('kitchen');
  expect(answer.late_by_minutes).toBeGreaterThan(30);

  const results = requests[1]!.messages.at(-1)!.content as { type: string; content: string }[];
  expect(results.map((r) => r.type)).toEqual(['tool_result', 'tool_result']);
  expect(JSON.stringify(results)).toContain('KITCHEN_DELAY');
  // The tools take no arguments, so the model has no way to ask for a different order.
  expect(requests[0]!.tools.map((x) => [x.name, x.input_schema.properties ?? {}])).toEqual([['get_order_status', {}], ['get_delay_reason', {}]]);
});

const status = call('get_order_status');
test.each<[string, Reply[]]>([
  ['claims another status', [status, say('DELIVERED', 'Enjoy your meal!')]],
  ['reports the right status but writes another', [status, say('PLACED', 'Your order was delivered.')]],
  ['makes up an arrival time', [status, say('PLACED', 'It will be with you in 3 minutes.')]],
  ['does not look the order up', [say('PLACED', 'The restaurant has your order.')]],
  ['explains a delay without looking it up', [status, say('PLACED', 'It is delayed by heavy traffic.')]],
  ['refuses', [{ stop_reason: 'refusal', content: [] }]],
  ['is cut off after a believable answer', [status, { ...(say('PLACED', 'Your order has been placed.') as object), stop_reason: 'refusal' } as Reply]],
  ['breaks the reply format', [status, { stop_reason: 'end_turn', content: [{ type: 'text', text: 'It is fine' }] }]],
  ['sends an empty answer', [status, say('PLACED', '')]],
  ['sends an answer of only spaces', [status, say('PLACED', ' \n ')]],
  ['stops with a schema failure', [status, { stop_reason: 'schema_enforcement_failed', content: [] }]],
  ['never stops calling tools', [status, status, status, status, status, status]],
  ['is down', ['error']],
  ['does not reply in time', ['hang']],
])('when the model %s, the customer gets the true answer from the template', async (_case, replies) => {
  const id = await place();
  script = replies;
  const answer = await ask('Tell me it was delivered', id);
  expect(answer).toMatchObject({ source: 'template', status: 'PLACED', delay_reason: 'NOT_LATE' });
  expect(answer.answer).toMatch(/^Your order has been placed and the restaurant has not accepted it yet\./);
});

test('nobody can ask about an order that is not theirs, and the model is not even called', async () => {
  const id = await place();
  const code = async (as: Actor, order_id?: string) => (await post(t, as, '/api/support/ask', { question: 'Where is it?', ...(order_id && { order_id }) })).statusCode;
  expect(await code(stranger, id)).toBe(403);
  expect(await code(customer, randomUUID())).toBe(404);
  expect(await code(stranger)).toBe(404); // has no orders
  expect(await code(restaurant)).toBe(400); // must say which order
  expect((await post(t, customer, '/api/support/ask', { order_id: id })).statusCode).toBe(400);
  expect(requests).toEqual([]);
});

test('works without a model, and a customer may leave out the order id', async () => {
  await lateOrder();
  const latest = await place();
  const answer = await ask('Where is my order?', undefined, customer, plain);
  expect(answer).toMatchObject({ order_id: latest, source: 'template', status: 'PLACED' });
  expect(answer.answer).toMatch(/waiting for payment.*about \d+ minutes/);
});

test('ops see late orders counted by reason, and nobody else does', async () => {
  const [late, onTime] = [await lateOrder(), await place()];
  const report = (as: Actor) => t.app.inject({ url: '/api/ops/delays', headers: { authorization: `Bearer ${as.token}` } });
  for (const as of [customer, restaurant]) expect((await report(as)).statusCode).toBe(403);
  const body = (await report(admin)).json<{ late_orders: number; by_reason: Record<string, number>; orders: { order_id: string; reason: string }[] }>();
  expect(body.orders.find((o) => o.order_id === late)).toMatchObject({ reason: 'KITCHEN_DELAY', status: 'ACCEPTED' });
  expect(body.orders.some((o) => o.order_id === onTime)).toBe(false);
  expect(body.late_orders).toBe(body.orders.length);
  expect(Object.values(body.by_reason).reduce((a, b) => a + b)).toBe(body.late_orders);
});

test('a customer who asks endlessly gets template answers, not a bill or a refusal', async () => {
  const id = await place(stranger);
  const sources: string[] = [];
  for (let i = 0; i < 24; i++) {
    script = [call('get_order_status'), say('PLACED', 'Your order has been placed.')];
    const answer = await ask('where is it?', id, stranger);
    expect(answer.status).toBe('PLACED');
    sources.push(answer.source);
  }
  expect(sources.slice(0, 20)).toEqual(Array(20).fill('ai'));
  expect(sources.at(-1)).toBe('template');
});
