import type pg from 'pg';
import { withTransaction } from '../../db/pool.js';
import type { LocationStore } from './store.js';

const SNAPSHOT_LOCK = 727_002;

/** Copies positions that changed since `since` to Postgres in one statement. Returns how many riders were updated. */
export async function snapshotPositions(pool: pg.Pool, store: LocationStore, since: number): Promise<number> {
  const positions = await store.changedSince(since);
  if (positions.length === 0) return 0;
  return withTransaction(pool, async (tx) => {
    // One instance at a time: two bulk updates locking the same riders in different orders could deadlock.
    const { rows } = await tx.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS locked', [SNAPSHOT_LOCK]);
    if (!rows[0]!.locked) return 0;
    const result = await tx.query(
      `UPDATE riders r SET last_lat = p.lat, last_lng = p.lng, last_seen_at = to_timestamp(p.at / 1000)
         FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::float8[]) AS p(id, lat, lng, at)
        WHERE r.id = p.id`,
      [positions.map((p) => p.riderId), positions.map((p) => p.lat), positions.map((p) => p.lng), positions.map((p) => p.at)],
    );
    return result.rowCount ?? 0;
  });
}
