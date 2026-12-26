import { z } from 'zod';
import { pointSchema } from '../../shared/geo.js';
import { ORDER_STATUSES } from './state-machine.js';

/** Stands in for a menu lookup: the brief has no menu endpoint, so a price may be missing. */
const STANDARD_PRICE = 100;

const itemSchema = z.object({
  name: z.string().trim().min(1).max(200),
  quantity: z.number().int().min(1).max(100).default(1),
  price: z.number().min(0).max(100_000).default(STANDARD_PRICE).describe('Price of one unit, in rupees'),
});

export const createOrderSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(itemSchema).min(1).max(50),
  drop: pointSchema.optional().describe('Where to deliver. Defaults to a point near the restaurant'),
});
export type CreateOrderInput = z.infer<typeof createOrderSchema>;

export const createOrderHeaders = z.object({ 'idempotency-key': z.string().trim().min(1).max(200) });
export const orderParams = z.object({ id: z.uuid() });
export const statusSchema = z.object({ status: z.enum(ORDER_STATUSES) });

const time = z.iso.datetime().nullable();
export const orderSchema = z.object({
  id: z.uuid(),
  status: z.enum(ORDER_STATUSES),
  total: z.number(),
  payment_status: z.enum(['PENDING', 'PAID', 'REFUND_DUE']),
  customer_id: z.uuid(),
  restaurant_id: z.uuid(),
  rider_id: z.uuid().nullable(),
  items: z.array(itemSchema),
  pickup: pointSchema,
  drop: pointSchema,
  prep_minutes: z.number(),
  promised_at: time,
  placed_at: time,
  paid_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
});
export type Order = z.infer<typeof orderSchema>;
