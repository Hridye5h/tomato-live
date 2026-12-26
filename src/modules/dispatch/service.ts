import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../shared/errors.js';
import type { LocationStore } from '../locations/store.js';
import { lockOrder, logEvent } from '../orders/service.js';

export const OFFER_SECONDS = 30;
const SEARCH_RADIUS_M = 10_000;
const SEARCH_LIMIT = 500;
const RECOVERY_BATCH = 500;
const QUEUE_START = { ready_at: '-infinity', id: '00000000-0000-0000-0000-000000000000' };

/** Work to do soon. Losing a job only causes a delay, because `recover` finds the same work in Postgres. */
export interface DispatchJobs {
  offer(orderId: string): void;
  expire(offerId: string, delayMs: number): void;
}

interface Offer {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'OFFERED' | 'ACCEPTED' | 'EXPIRED' | 'DECLINED' | 'CANCELLED';
}

/**
 * Finds a rider for each READY order. Every change is one transaction that locks the order first and then at
 * most one rider, so transactions cannot deadlock. Every method is safe to repeat and to run in parallel.
 */
export class Dispatcher {
  /** The last waiting order that recovery looked at. */
  private position = QUEUE_START;

  constructor(
    private readonly deps: { pool: pg.Pool; store: LocationStore; jobs: DispatchJobs; logger: FastifyBaseLogger },
    private readonly offerSeconds = OFFER_SECONDS,
  ) {}

  /** Call after the order's READY status has been committed. */
  orderReady(orderId: string): void {
    this.deps.jobs.offer(orderId);
  }

  /** Offers the order to the best free rider. Does nothing if it is not waiting for one. */
  async offerNext(orderId: string): Promise<'offered' | 'not_waiting' | 'no_rider'> {
    const { pool, store, jobs } = this.deps;
    const { rows: waiting } = await pool.query<{ lat: number; lng: number }>(
      `SELECT r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
        WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'OFFERED')`,
      [orderId],
    );
    const pickup = waiting[0];
    if (!pickup) return 'not_waiting';

    const nearby = await store.nearest(pickup, SEARCH_RADIUS_M, SEARCH_LIMIT);
    // Everyone gets one chance, nearest first, before anyone gets a second.
    const { rows: candidates } = await pool.query<{ id: string; distance_m: number }>(
      `SELECT r.id, c.distance_m
         FROM unnest($2::uuid[], $3::float8[]) AS c(id, distance_m)
         JOIN riders r ON r.id = c.id AND r.load < r.capacity
         LEFT JOIN offers f ON f.rider_id = r.id AND f.order_id = $1
        GROUP BY r.id, c.distance_m
       HAVING count(*) FILTER (WHERE f.status = 'DECLINED' AND f.responded_at > clock_timestamp() - interval '30 seconds') = 0
        ORDER BY count(f.id), c.distance_m`,
      [orderId, nearby.map((r) => r.riderId), nearby.map((r) => r.distanceM)],
    );

    // The list may be out of date by now, so each attempt checks everything again under the locks.
    for (const { id: riderId, distance_m: distance } of candidates) {
      const result = await withTransaction(pool, (tx) => this.tryOffer(tx, orderId, riderId, distance));
      if (result === 'rider_full') continue;
      if (result === 'not_waiting') return result;
      jobs.expire(result.offerId, this.offerSeconds * 1000);
      return 'offered';
    }
    return 'no_rider';
  }

  private async tryOffer(tx: pg.PoolClient, orderId: string, riderId: string, distanceM: number) {
    const order = await lockOrder(tx, orderId);
    const open = await tx.query("SELECT 1 FROM offers WHERE order_id = $1 AND status = 'OFFERED'", [orderId]);
    if (order.status !== 'READY' || order.rider_id !== null || open.rowCount !== 0) return 'not_waiting' as const;

    // An offer holds a slot, so a burst of orders spreads out instead of all going to the nearest rider.
    const reserved = await tx.query('UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity', [riderId]);
    if (reserved.rowCount === 0) return 'rider_full' as const;

    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
       VALUES ($1, $2, $3, clock_timestamp() + make_interval(secs => $4)) RETURNING id`,
      [orderId, riderId, Math.round(distanceM), this.offerSeconds],
    );
    const offerId = rows[0]!.id;
    await logEvent(tx, orderId, 'OFFERED', null, { offer_id: offerId, rider_id: riderId });
    return { offerId };
  }

  /** Offers this rider can still accept. */
  async openOffers(riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
    const { rows } = await this.deps.pool.query<{ offer_id: string; order_id: string }>(
      `SELECT id AS offer_id, order_id FROM offers
        WHERE rider_id = $1 AND status = 'OFFERED' AND expires_at > clock_timestamp() ORDER BY created_at`,
      [riderId],
    );
    return rows;
  }

  async accept(riderId: string, offerId: string): Promise<{ order_id: string }> {
    const offer = await this.ownOffer(riderId, offerId);
    return withTransaction(this.deps.pool, async (tx) => {
      await lockOrder(tx, offer.order_id);
      // clock_timestamp(), because now() stands still while this transaction waits for the lock.
      const accepted = await tx.query(
        `UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
          WHERE id = $1 AND status = 'OFFERED' AND expires_at > clock_timestamp()`,
        [offerId],
      );
      if (accepted.rowCount === 0) {
        await assertAlready(tx, offerId, 'ACCEPTED');
        return { order_id: offer.order_id };
      }
      // The rider's load stays the same: the slot held for the offer now belongs to the order.
      const assigned = await tx.query(
        "UPDATE orders SET rider_id = $2, assigned_at = clock_timestamp() WHERE id = $1 AND status = 'READY' AND rider_id IS NULL",
        [offer.order_id, riderId],
      );
      if (assigned.rowCount === 0) throw new Error(`Order ${offer.order_id} had an open offer but was not waiting for a rider`);
      await logEvent(tx, offer.order_id, 'ASSIGNED', riderId, { offer_id: offerId });
      return { order_id: offer.order_id };
    });
  }

  async decline(riderId: string, offerId: string): Promise<{ order_id: string }> {
    const offer = await this.ownOffer(riderId, offerId);
    await withTransaction(this.deps.pool, async (tx) => {
      if (!(await closeOffer(tx, offer, 'DECLINED'))) await assertAlready(tx, offerId, 'DECLINED');
    });
    this.deps.jobs.offer(offer.order_id);
    return { order_id: offer.order_id };
  }

  /** Closes the offer if its time is up, then offers the order to the next rider. */
  async expire(offerId: string): Promise<void> {
    const offer = await this.findOffer(offerId);
    if (!offer) return;
    const expired = await withTransaction(this.deps.pool, (tx) => closeOffer(tx, offer, 'EXPIRED'));
    if (expired) await this.offerNext(offer.order_id);
  }

  /**
   * Does whatever is due according to Postgres alone. Runs every few seconds, so it covers lost jobs, crashes
   * and an emptied Redis, and also retries orders that found no free rider, oldest first.
   *
   * Each run continues where the last one stopped, and starts again at the oldest order after reaching the end.
   * Always starting at the oldest would let a full batch of orders that nobody can take block all newer ones.
   */
  async recover(): Promise<void> {
    const { pool, logger } = this.deps;
    const attempt = async (id: string, work: Promise<unknown>) => {
      // One order that keeps failing must not stop the ones behind it.
      await work.catch((err: unknown) => logger.error({ err, id }, 'dispatch recovery failed'));
    };

    const { rows: due } = await pool.query<{ id: string }>(
      "SELECT id FROM offers WHERE status = 'OFFERED' AND expires_at <= clock_timestamp() ORDER BY expires_at LIMIT $1",
      [RECOVERY_BATCH],
    );
    for (const { id } of due) await attempt(id, this.expire(id));

    // As text, because a JavaScript date would drop the microseconds and lose the place.
    const { rows: waiting } = await pool.query<typeof QUEUE_START>(
      `SELECT o.id, o.ready_at::text FROM orders o
        WHERE o.status = 'READY' AND o.rider_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.status = 'OFFERED')
          AND (o.ready_at, o.id) > ($2::timestamptz, $3::uuid)
        ORDER BY o.ready_at, o.id LIMIT $1`,
      [RECOVERY_BATCH, this.position.ready_at, this.position.id],
    );
    this.position = (waiting.length === RECOVERY_BATCH && waiting.at(-1)) || QUEUE_START;
    for (const { id } of waiting) await attempt(id, this.offerNext(id));
  }

  private async findOffer(offerId: string): Promise<Offer | undefined> {
    const { rows } = await this.deps.pool.query<Offer>('SELECT id, order_id, rider_id, status FROM offers WHERE id = $1', [offerId]);
    return rows[0];
  }

  private async ownOffer(riderId: string, offerId: string): Promise<Offer> {
    const offer = await this.findOffer(offerId);
    if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
    if (offer.rider_id !== riderId) throw new AppError(403, 'FORBIDDEN', 'This offer is for another rider');
    return offer;
  }
}

/** Closes an open offer and frees the rider's slot. Returns false if there was nothing to close. */
async function closeOffer(tx: pg.PoolClient, offer: Offer, status: 'EXPIRED' | 'DECLINED'): Promise<boolean> {
  await lockOrder(tx, offer.order_id);
  const inTime = status === 'EXPIRED' ? '<=' : '>';
  const closed = await tx.query(
    `UPDATE offers SET status = $2, responded_at = clock_timestamp()
      WHERE id = $1 AND status = 'OFFERED' AND expires_at ${inTime} clock_timestamp()`,
    [offer.id, status],
  );
  if (closed.rowCount === 0) return false;
  await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [offer.rider_id]);
  await logEvent(tx, offer.order_id, `OFFER_${status}`, status === 'DECLINED' ? offer.rider_id : null, {
    offer_id: offer.id,
    rider_id: offer.rider_id,
  });
  return true;
}

/** For an answer that changed nothing: fine if it repeats the rider's earlier answer, otherwise says why it failed. */
async function assertAlready(tx: pg.PoolClient, offerId: string, answer: 'ACCEPTED' | 'DECLINED'): Promise<void> {
  const { rows } = await tx.query<Pick<Offer, 'status'>>('SELECT status FROM offers WHERE id = $1', [offerId]);
  const status = rows[0]!.status;
  if (status === answer) return;
  // Still OFFERED means the time is up but the timer has not closed it yet.
  if (status === 'OFFERED' || status === 'EXPIRED') throw new AppError(410, 'OFFER_EXPIRED', 'The time to answer this offer has passed');
  throw new AppError(409, 'OFFER_NOT_OPEN', `This offer is already ${status}`, { status });
}
