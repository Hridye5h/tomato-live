import { afterAll, beforeAll, expect, test } from 'vitest';
import { startTestApp, type TestApp } from '../harness.js';

let t: TestApp;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.close());

test('health and readiness are ok', async () => {
  expect((await t.app.inject('/health')).json()).toEqual({ status: 'ok' });
  const ready = await t.app.inject('/ready');
  expect(ready.statusCode).toBe(200);
  expect(ready.json()).toEqual({ status: 'ok', checks: { postgres: 'ok', redis: 'ok' } });
});

test('readiness names the dependency that is down', async () => {
  const broken = await startTestApp({ REDIS_URL: 'redis://127.0.0.1:1' });
  const res = await broken.app.inject('/ready');
  await broken.close();

  expect(res.statusCode).toBe(503);
  expect(res.json()).toEqual({ status: 'down', checks: { postgres: 'ok', redis: 'down' } });
});

test('API docs are served and list the routes', async () => {
  expect((await t.app.inject('/docs')).statusCode).toBe(200);
  const spec = (await t.app.inject('/docs/json')).json<{ paths: Record<string, unknown> }>();
  expect(Object.keys(spec.paths)).toEqual(
    expect.arrayContaining(['/health', '/ready', '/api/auth/register', '/api/auth/login', '/api/eval/actors']),
  );
});

test('the bare link opens the docs, and other unknown paths are still 404', async () => {
  const home = await t.app.inject('/');
  expect([home.statusCode, home.headers.location]).toEqual([302, '/docs']);
  expect((await t.app.inject('/nothing-here')).statusCode).toBe(404);
  const spec = (await t.app.inject('/docs/json')).json<{ paths: object }>();
  expect(spec.paths).not.toHaveProperty('/');
});
