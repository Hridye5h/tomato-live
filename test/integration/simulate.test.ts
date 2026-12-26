import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { simulate, type SimulationOptions } from '../../scripts/simulate/run.js';
import { createDispatchQueue } from '../../src/modules/dispatch/queue.js';
import { seedTestLogins } from '../../src/seed.js';
import { simulationTestConfig as config } from '../env.js';
import { brokenInvariants, startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
let options: SimulationOptions;
let stop: () => Promise<void>;

beforeAll(async () => {
  const queue = createDispatchQueue(config.REDIS_URL, pino({ level: 'silent' }));
  t = await startTestApp(config, { jobs: queue.jobs });
  await seedTestLogins(t.pool);
  const stopWorker = queue.startWorker(t.dispatcher);
  await t.app.listen({ host: '127.0.0.1', port: 0 });
  options = {
    baseUrl: `http://127.0.0.1:${(t.app.server.address() as AddressInfo).port}`,
    riders: 8, orders: 12, windowSeconds: 1, settleSeconds: 40, riderCapacity: 2, legSeconds: 0.3, pingSeconds: 0.1, ignoreRate: 0, declineRate: 0,
  };
  stop = async () => {
    await stopWorker();
    await queue.close();
    await t.close();
  };
});
afterAll(() => stop());

test('a small run delivers every order and finds nothing wrong', async () => {
  const result = await simulate(options);
  expect(result.violations).toEqual([]);
  expect(result).toMatchObject({ delivered: 12, serverErrors: 0, lostRequests: 0, streams: { sawDelivery: 12 } });
  expect(result.pingToCustomerMs.length).toBeGreaterThan(0);
  expect(await brokenInvariants(t.pool)).toEqual([]);
}, 60_000);

test('orders nobody takes are reported, then cancelled so the server stops looking for riders', async () => {
  const result = await simulate({ ...options, orders: 3, windowSeconds: 0, settleSeconds: 4, declineRate: 1 });
  expect(result.violations.filter((v) => v.startsWith('Not delivered'))).toHaveLength(3);
  const { rows } = await t.pool.query<{ status: string }>('SELECT status FROM orders WHERE id = ANY($1)', [result.orderIds]);
  expect(rows.map((r) => r.status)).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED']);
}, 60_000);
