import { loadConfig } from '../src/config.js';

/** Tests use their own database and Redis index, never the development ones. */
export const testConfig = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/tomato_test',
  JWT_SECRET: 'test-secret-that-is-at-least-32-characters',
  PAYMENT_WEBHOOK_SECRET: 'whsec_for_automated_tests',
  MOCK_PAYMENTS_ENABLED: 'true',
  EVAL_HOOKS_ENABLED: 'true',
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/15',
});

/** Dispatch recovery acts on every waiting order, so its tests must not share a database with the others. */
export const dispatchTestConfig = {
  ...testConfig,
  DATABASE_URL: testConfig.DATABASE_URL.replace(/_test$/, '_dispatch_test'),
  REDIS_URL: testConfig.REDIS_URL.replace(/\d+$/, '14'),
};

/** The simulator needs a running dispatcher, which would interfere with the other tests. */
export const simulationTestConfig = {
  ...testConfig,
  DATABASE_URL: testConfig.DATABASE_URL.replace(/_test$/, '_simulation_test'),
  REDIS_URL: testConfig.REDIS_URL.replace(/\d+$/, '12'),
};
