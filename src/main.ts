import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { startLocationMaintenance } from './modules/locations/maintenance.js';
import { LocationStore } from './modules/locations/store.js';
import { createRedis } from './redis/client.js';
import { createLogger } from './shared/logger.js';

const config = loadConfig();
const logger = createLogger(config);
const pool = createPool(config.DATABASE_URL);
const redis = createRedis(config.REDIS_URL, (err) => logger.error({ err }, 'redis connection error'));
// An idle connection can drop at any time; without a listener that would crash the process.
pool.on('error', (err) => logger.error({ err }, 'postgres connection error'));
const app = await buildApp({ config, logger, pool, redis });
const stopMaintenance = startLocationMaintenance({ pool, store: new LocationStore(redis), logger });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  logger.info({ signal }, 'shutting down');
  await app.close(); // stop taking requests and finish the ones in progress
  await stopMaintenance();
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
