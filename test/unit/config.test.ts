import { expect, test } from 'vitest';
import { loadConfig } from '../../src/config.js';

const valid = { DATABASE_URL: 'postgres://u:secret@localhost/db', REDIS_URL: 'redis://localhost:6379', JWT_SECRET: 'x'.repeat(32), PAYMENT_WEBHOOK_SECRET: 'x'.repeat(16) };

test('fills in defaults and converts the port to a number', () => {
  expect(loadConfig({ ...valid, PORT: '8080' })).toMatchObject({ NODE_ENV: 'development', PORT: 8080 });
});

test('names every bad setting without printing its value', () => {
  const load = () => loadConfig({ DATABASE_URL: 'mysql://u:secret@localhost/db' });
  expect(load).toThrow(/DATABASE_URL[\s\S]*REDIS_URL/);
  expect(load).not.toThrow(/secret/);
});

test('production refuses the public example secret', () => {
  const example = { ...valid, JWT_SECRET: 'local-development-only-change-me-please' };
  expect(() => loadConfig({ ...example, NODE_ENV: 'production' })).toThrow(/JWT_SECRET/);
  expect(loadConfig(example).EVAL_HOOKS_ENABLED).toBe(false);
});
