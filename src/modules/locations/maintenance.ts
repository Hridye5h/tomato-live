import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { startLoop } from '../../shared/loop.js';
import { snapshotPositions } from './snapshot.js';
import type { LocationStore } from './store.js';

const SWEEP_EVERY_MS = 5_000;
const SNAPSHOT_EVERY_MS = 10_000;

/** Background work for locations. Returns a function that stops it. */
export function startLocationMaintenance(deps: { pool: pg.Pool; store: LocationStore; logger: FastifyBaseLogger }): () => Promise<void> {
  const { pool, store, logger } = deps;

  const stopSweep = startLoop('offline-sweep', SWEEP_EVERY_MS, logger, async () => {
    const count = await store.removeSilent();
    if (count > 0) logger.info({ count }, 'riders went offline');
  });

  let since = Date.now();
  const stopSnapshot = startLoop('position-snapshot', SNAPSHOT_EVERY_MS, logger, async () => {
    const startedAt = Date.now();
    await snapshotPositions(pool, store, since);
    since = startedAt; // only after success, so a failed run is made up by the next one
  });

  return async () => {
    await Promise.all([stopSweep(), stopSnapshot()]);
  };
}
