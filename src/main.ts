import Anthropic from '@anthropic-ai/sdk';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { createDispatchQueue } from './modules/dispatch/queue.js';
import { Dispatcher } from './modules/dispatch/service.js';
import { startLocationMaintenance } from './modules/locations/maintenance.js';
import { LocationStore } from './modules/locations/store.js';
import { TrackingFeed } from './modules/tracking/feed.js';
import { createRedis } from './redis/client.js';
import { createLogger } from './shared/logger.js';
import { startLoop } from './shared/loop.js';

const RECOVER_EVERY_MS = 2_000;

const config = loadConfig();
const logger = createLogger(config);
const pool = createPool(config.DATABASE_URL);
const onRedisError = (err: Error) => logger.error({ err }, 'redis connection error');
const redis = createRedis(config.REDIS_URL, onRedisError);
// An idle connection can drop at any time; without a listener that would crash the process.
pool.on('error', (err) => logger.error({ err }, 'postgres connection error'));
const store = new LocationStore(redis);
const queue = createDispatchQueue(config.REDIS_URL, logger);
const dispatcher = new Dispatcher({ pool, store, jobs: queue.jobs, logger });
const subscriber = createRedis(config.REDIS_URL, onRedisError, { blocking: true });
const feed = new TrackingFeed({ databaseUrl: config.DATABASE_URL, subscriber, logger });
await feed.start();
const agent = config.ANTHROPIC_API_KEY
  ? { client: new Anthropic({ apiKey: config.ANTHROPIC_API_KEY, maxRetries: 1 }), model: config.SUPPORT_MODEL }
  : null;
if (!agent) logger.warn('ANTHROPIC_API_KEY is not set: support will answer from templates');
const app = await buildApp({ config, logger, pool, redis, store, dispatcher, feed, agent });
const stopMaintenance = startLocationMaintenance({ pool, store, logger });
const stopWorker = queue.startWorker(dispatcher);
const stopRecovery = startLoop('dispatch-recovery', RECOVER_EVERY_MS, logger, () => dispatcher.recover());

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  await app.close(); // stop taking requests and finish the ones in progress
  await Promise.all([stopMaintenance(), stopWorker(), stopRecovery()]);
  await Promise.all([queue.close(), feed.close()]);
  await pool.end();
  redis.disconnect();
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      logger.error({ err }, 'shutdown failed');
      process.exit(1);
    });
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
