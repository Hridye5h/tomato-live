import type pg from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/pool.js';
import { AppError } from '../../shared/errors.js';
import { lockOrder, logEvent, setStatus } from '../orders/service.js';

export const paymentEventSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.literal('payment.succeeded'),
  data: z.object({ order_id: z.uuid(), amount: z.number().min(0) }),
});
export type PaymentEvent = z.infer<typeof paymentEventSchema>;

/** Reads a verified body. Returns null for event types we do not handle. */
export function parseEvent(rawBody: Buffer): PaymentEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new AppError(400, 'BAD_REQUEST', 'Body is not valid JSON');
  }
  const type = z.object({ type: z.string() }).safeParse(json);
  if (type.success && type.data.type !== 'payment.succeeded') return null;

  const event = paymentEventSchema.safeParse(json);
  if (!event.success) {
    const issues = event.error.issues.map((i) => ({ path: `/${i.path.join('/')}`, message: i.message }));
    throw new AppError(400, 'VALIDATION_ERROR', 'Event is not valid', { issues });
  }
  return event.data;
}

/** Applies the event at most once. Returns false if it had already been applied. */
export function applyPayment(pool: pg.Pool, event: PaymentEvent, options: { autoAccept: boolean }): Promise<boolean> {
  const { order_id: orderId, amount } = event.data;
  return withTransaction(pool, async (tx) => {
    // The same lock that status changes take, so paying and cancelling cannot overlap.
    const order = await lockOrder(tx, orderId);

    const inserted = await tx.query(
      'INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [event.id, orderId, event.type, amount],
    );
    if (inserted.rowCount === 0) return false;

    if (Math.round(amount * 100) !== Math.round(order.total * 100)) {
      // Throwing also undoes the insert, so a corrected event with this id can still be applied.
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not equal the order total', { expected: order.total, received: amount });
    }

    if (order.payment_status !== 'PENDING') {
      // A second, separate payment. The order is unaffected, but someone must return the money.
      await logEvent(tx, orderId, 'EXTRA_PAYMENT', null, { payment_event_id: event.id, amount });
      return true;
    }

    const paymentStatus = order.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID';
    await tx.query('UPDATE orders SET payment_status = $2, paid_at = clock_timestamp() WHERE id = $1', [orderId, paymentStatus]);
    await logEvent(tx, orderId, paymentStatus, null, { payment_event_id: event.id });
    if (options.autoAccept && order.status === 'PLACED') await setStatus(tx, order, 'ACCEPTED', null);
    return true;
  });
}
