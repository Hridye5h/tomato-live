import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createRedis } from '../../src/redis/client.js';
import { createLogger } from '../../src/shared/logger.js';
import { RateLimiter } from '../../src/shared/rate-limit.js';
import { testConfig } from '../env.js';
import { type Actor, createActors, startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
let other: Redis;
const logger = createLogger(testConfig);

beforeAll(async () => {
  t = await startTestApp();
  other = createRedis(testConfig.REDIS_URL, () => {});
  await Promise.all([t.redis.ping(), other.ping()]);
});
afterAll(async () => {
  other.disconnect();
  await t.close();
});

const auth = (actor: Actor) => ({ authorization: `Bearer ${actor.token}` });
// Has no body, so it is refused as invalid right after the limit lets it through.
const badOrder = (actor: Actor, app = t) => app.app.inject({ method: 'POST', url: '/api/orders', headers: auth(actor) });
const statuses = (replies: { statusCode: number }[], status: number) => replies.filter((r) => r.statusCode === status).length;

test('one account sending far too much is refused, and nobody else is', async () => {
  const [noisy, calm] = (await createActors(t, { customers: 2 })).customers as [Actor, Actor];
  const startedAt = Date.now();
  const replies = await Promise.all(Array.from({ length: 900 }, () => badOrder(noisy)));
  const refilled = Math.ceil(((Date.now() - startedAt) / 1000) * 20);
  const passed = statuses(replies, 400);
  expect(passed).toBeGreaterThanOrEqual(600);
  expect(passed).toBeLessThanOrEqual(600 + refilled);
  expect(statuses(replies, 429)).toBe(900 - passed);

  const refused = replies.find((r) => r.statusCode === 429)!;
  expect(refused.headers['retry-after']).toBe('1');
  expect(refused.json()).toMatchObject({ error: { code: 'RATE_LIMITED', message: 'Too many requests, try again in 1 s', details: { retry_after_seconds: 1 } } });

  // 50 at once, because a single request could pass on a token that had just refilled.
  const fifty = <T>(send: () => Promise<T>) => Promise.all(Array.from({ length: 50 }, send));
  expect(statuses(await fifty(() => badOrder(calm)), 400)).toBe(50);
  // Reading has its own limit, so the noisy customer can still follow their order.
  const read = () => t.app.inject({ url: `/api/orders/${randomUUID()}`, headers: auth(noisy) });
  expect(statuses(await fifty(read), 404)).toBe(50);
});

test('two servers share one limit, and it refills over time', async () => {
  const servers = [new RateLimiter(t.redis, logger), new RateLimiter(other, logger)];
  const subject = randomUUID();
  const startedAt = Date.now();
  const waits = await Promise.all(Array.from({ length: 200 }, (_, i) => servers[i % 2]!.take('login', subject)));
  const allowed = waits.filter((seconds) => seconds === 0).length;
  expect(allowed).toBeGreaterThanOrEqual(30);
  expect(allowed).toBeLessThanOrEqual(30 + Math.ceil((Date.now() - startedAt) / 1000));

  await sleep(1_100);
  expect(await servers[0]!.take('login', subject)).toBe(0);
  expect(await t.redis.pttl(`limit:login:${subject}`)).toBeGreaterThan(0); // idle buckets clean themselves up
});

test('password guessing against one email is slowed down', async () => {
  const guess = async (email: string) =>
    (await t.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'wrong password' } })).statusCode;
  const email = `${randomUUID()}@example.com`;
  expect(await guess(email)).toBe(401);
  // Uses up the rest directly, because each real guess costs a slow password hash.
  const limiter = new RateLimiter(t.redis, logger);
  for (let i = 0; i < 60; i++) await limiter.take('login', email);
  expect(await guess(email)).toBe(429);
  expect(await guess(`  ${email.toUpperCase()}`)).toBe(429); // another spelling is the same account
  expect(await guess(`${randomUUID()}@example.com`)).toBe(401);
});

test('a missing or stuck Redis lets requests through quickly', async () => {
  const missing = createRedis('redis://127.0.0.1:1/0', () => {});
  const stuck = { status: 'ready', eval: () => new Promise(() => {}) } as unknown as Redis;
  try {
    // With no connection there is nothing to wait for. A stuck one is given up on after a short wait.
    for (const [redis, withinMs] of [[missing, 100], [stuck, 3_000]] as const) {
      const startedAt = Date.now();
      expect(await new RateLimiter(redis, logger).take('write', 'someone')).toBe(0);
      expect(Date.now() - startedAt).toBeLessThan(withinMs);
    }
  } finally {
    missing.disconnect();
  }
});

test('limits can be switched off', async () => {
  const off = await startTestApp({ RATE_LIMIT_ENABLED: false });
  try {
    const customer = (await createActors(off, { customers: 1 })).customers[0]!;
    const replies = await Promise.all(Array.from({ length: 700 }, () => badOrder(customer, off)));
    expect(statuses(replies, 400)).toBe(700);
  } finally {
    await off.close();
  }
});
