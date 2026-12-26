import type pg from 'pg';
import type { LocationStore, Position } from '../locations/store.js';
import type { Order } from '../orders/schemas.js';
import { loadOrders } from '../orders/service.js';

/** Everything support may say about an order comes from here. */
export interface OrderFacts {
  order: Order;
  offersMade: number;
  /** Last known position of the assigned rider. */
  rider: Position | null;
}

export async function loadFacts(pool: pg.Pool, store: LocationStore, orderIds: string[]): Promise<OrderFacts[]> {
  const orders = await loadOrders(pool, orderIds);
  const [offers, positions] = await Promise.all([
    pool.query<{ order_id: string; made: number }>(
      'SELECT order_id, count(*)::int AS made FROM offers WHERE order_id = ANY($1) GROUP BY order_id',
      [orderIds],
    ),
    store.positions([...new Set(orders.flatMap((o) => o.rider_id ?? []))]),
  ]);
  const made = new Map(offers.rows.map((row) => [row.order_id, row.made]));
  return orders.map((order) => ({
    order,
    offersMade: made.get(order.id) ?? 0,
    rider: (order.rider_id && positions.get(order.rider_id)) || null,
  }));
}
