import { createHash } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from '../../db/pool.js';
import type { AuthUser } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';
import { type Point, randomPointNear, travelSeconds } from '../../shared/geo.js';
import { DISPATCH_ALLOWANCE_S } from '../tracking/eta.js';
import type { CreateOrderInput, Order } from './schemas.js';
import { assertTransition, type OrderStatus } from './state-machine.js';

type Db = pg.Pool | pg.PoolClient;

const DEFAULT_DROP_RADIUS_M = 2_000;
/** Postgres channel that announces every order event as "<order id> <type>". */
export const ORDER_CHANNEL = 'order_changed';

/** The column recording when each status was reached. These names go into SQL, so they must stay constants. */
const REACHED_AT = {
  PLACED: 'placed_at',
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
} as const satisfies Record<OrderStatus, string>;

const TIMES = ['promised_at', 'placed_at', 'paid_at', 'accepted_at', 'ready_at', 'assigned_at', 'picked_up_at', 'delivered_at', 'cancelled_at'] as const;

type OrderRow = Omit<Order, 'pickup' | 'drop' | (typeof TIMES)[number]> &
  Record<(typeof TIMES)[number], Date | null> &
  Record<'pickup_lat' | 'pickup_lng' | 'drop_lat' | 'drop_lng', number>;

/** For internal use, like loadOrder. Orders that do not exist are left out. */
export async function loadOrders(db: Db, ids: string[]): Promise<Order[]> {
  const { rows } = await db.query<OrderRow>(
    `SELECT o.*, o.total::float8 AS total, r.lat AS pickup_lat, r.lng AS pickup_lng, r.prep_minutes
       FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = ANY($1)`,
    [ids],
  );
  return rows.map(toOrder);
}

/** For internal use. It does not check who is asking: see getOrder. */
export async function loadOrder(db: Db, id: string): Promise<Order> {
  const [order] = await loadOrders(db, [id]);
  if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  return order;
}

function toOrder(row: OrderRow): Order {
  const times = Object.fromEntries(TIMES.map((t) => [t, row[t]?.toISOString() ?? null])) as Pick<Order, (typeof TIMES)[number]>;
  return {
    ...row,
    ...times,
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    drop: { lat: row.drop_lat, lng: row.drop_lng },
  };
}

/** Admins, and the customer, restaurant and rider of this order. */
function assertCanAccess(user: AuthUser, order: Pick<Order, 'customer_id' | 'restaurant_id' | 'rider_id'>): void {
  const allowed = user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
  if (!allowed) throw new AppError(403, 'FORBIDDEN', 'This order is not yours');
}

/**
 * Records an event and announces it to live tracking. Postgres sends the announcement only when the transaction
 * commits, so clients never see a change that was rolled back, and a crash cannot lose one that was saved.
 * The actor is null when the system or the payment provider caused the event.
 */
export async function logEvent(tx: pg.PoolClient, orderId: string, type: string, actorId: string | null, data: object = {}): Promise<void> {
  await tx.query(
    `WITH event AS (INSERT INTO order_events (order_id, type, actor_id, data) VALUES ($1, $2, $3, $4) RETURNING order_id, type)
     SELECT pg_notify($5, order_id || ' ' || type) FROM event`,
    [orderId, type, actorId, data, ORDER_CHANNEL],
  );
}

/** Loads the order and holds its lock until the transaction ends, so changes to one order take turns. */
export async function lockOrder(tx: pg.PoolClient, id: string): Promise<Order> {
  await tx.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [id]);
  return loadOrder(tx, id);
}

/** Records a status change. The caller holds the lock and has checked that the move is allowed. */
export async function setStatus(tx: pg.PoolClient, order: Order, to: OrderStatus, actorId: string | null): Promise<void> {
  await tx.query(`UPDATE orders SET status = $2, ${REACHED_AT[to]} = clock_timestamp() WHERE id = $1`, [order.id, to]);
  await logEvent(tx, order.id, to, actorId, { from: order.status });
}

export async function getOrder(pool: pg.Pool, user: AuthUser, id: string): Promise<Order> {
  const order = await loadOrder(pool, id);
  assertCanAccess(user, order);
  return order;
}

/**
 * Creates the order, or returns the one already created with this key.
 * The key and the order commit together, so there is never a key without an order or the reverse.
 */
export async function createOrder(
  pool: pg.Pool,
  customer: AuthUser,
  key: string,
  input: CreateOrderInput,
): Promise<{ order: Order; replayed: boolean }> {
  // Validation has already put the fields in a fixed order, so equal requests hash equally.
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');

  return withTransaction(pool, async (tx) => {
    // If another request holds this key, this waits until that request commits or rolls back.
    const claim = await tx.query(
      'INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [customer.id, key, requestHash],
    );
    if (claim.rowCount === 0) {
      const { rows } = await tx.query<{ request_hash: string; order_id: string }>(
        'SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2',
        [customer.id, key],
      );
      const previous = rows[0]!;
      if (previous.request_hash !== requestHash) {
        throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different order');
      }
      return { order: await loadOrder(tx, previous.order_id), replayed: true };
    }

    const { rows: restaurants } = await tx.query<Point & { prep_minutes: number }>(
      'SELECT lat, lng, prep_minutes FROM restaurants WHERE id = $1',
      [input.restaurant_id],
    );
    const restaurant = restaurants[0];
    if (!restaurant) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');

    const drop = input.drop ?? randomPointNear(restaurant, DEFAULT_DROP_RADIUS_M);
    const promisedInSeconds = restaurant.prep_minutes * 60 + DISPATCH_ALLOWANCE_S + travelSeconds(restaurant, drop);
    // Added up in whole paise, because 0.1 + 0.2 is not 0.3 in floating point.
    const totalPaise = input.items.reduce((sum, item) => sum + Math.round(item.price * 100) * item.quantity, 0);

    const { rows } = await tx.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, drop_lat, drop_lng, promised_at)
       VALUES ($1, $2, $3, $4::numeric / 100, $5, $6, now() + make_interval(secs => $7)) RETURNING id`,
      [customer.id, input.restaurant_id, JSON.stringify(input.items), totalPaise, drop.lat, drop.lng, promisedInSeconds],
    );
    const id = rows[0]!.id;
    await tx.query('UPDATE idempotency_keys SET order_id = $3 WHERE customer_id = $1 AND key = $2', [customer.id, key, id]);
    await logEvent(tx, id, 'PLACED', customer.id);
    return { order: await loadOrder(tx, id), replayed: false };
  });
}

export async function changeStatus(pool: pg.Pool, user: AuthUser, id: string, to: OrderStatus): Promise<Order> {
  return withTransaction(pool, async (tx) => {
    const order = await lockOrder(tx, id);
    assertCanAccess(user, order);
    assertTransition({
      from: order.status,
      to,
      role: user.role,
      isPaid: order.payment_status === 'PAID',
      hasRider: order.rider_id !== null,
    });

    await setStatus(tx, order, to, user.id);
    if (to === 'CANCELLED') {
      await tx.query("UPDATE orders SET payment_status = 'REFUND_DUE' WHERE id = $1 AND payment_status = 'PAID'", [id]);
    }
    if (to === 'CANCELLED' || to === 'DELIVERED') await releaseRider(tx, order);
    return loadOrder(tx, id);
  });
}

/** Frees the slot held by the assigned rider, or by a rider who still has an open offer for this order. */
async function releaseRider(tx: pg.PoolClient, order: Order): Promise<void> {
  const { rows } = await tx.query<{ rider_id: string }>(
    `UPDATE offers SET status = 'CANCELLED', responded_at = clock_timestamp()
      WHERE order_id = $1 AND status = 'OFFERED' RETURNING rider_id`,
    [order.id],
  );
  // An assigned order has no open offer, so at most one rider is released.
  const riderId = order.rider_id ?? rows[0]?.rider_id;
  if (riderId) await tx.query('UPDATE riders SET load = load - 1 WHERE id = $1', [riderId]);
}
