import { type Point, travelSeconds } from '../../shared/geo.js';
import type { Order } from '../orders/schemas.js';

/** Time allowed for finding a rider, their trip to the restaurant and the handover. */
export const DISPATCH_ALLOWANCE_S = 10 * 60;
const HANDOVER_S = 2 * 60;

type EtaOrder = Pick<Order, 'status' | 'pickup' | 'drop' | 'prep_minutes' | 'accepted_at'>;

/** Seconds until delivery, from what is known now. Null for a cancelled order. */
export function etaSeconds(order: EtaOrder, rider: Point | null, now = Date.now()): number | null {
  const lastLeg = travelSeconds(order.pickup, order.drop);
  const prep = order.prep_minutes * 60;
  switch (order.status) {
    case 'PLACED':
      return Math.round(prep + DISPATCH_ALLOWANCE_S + lastLeg);
    case 'ACCEPTED': {
      const cookedFor = order.accepted_at ? (now - Date.parse(order.accepted_at)) / 1000 : 0;
      return Math.round(Math.max(0, prep - cookedFor) + DISPATCH_ALLOWANCE_S + lastLeg);
    }
    case 'READY':
      return Math.round((rider ? travelSeconds(rider, order.pickup) + HANDOVER_S : DISPATCH_ALLOWANCE_S) + lastLeg);
    case 'PICKED_UP':
      return Math.round(rider ? travelSeconds(rider, order.drop) : lastLeg);
    case 'DELIVERED':
      return 0;
    case 'CANCELLED':
      return null;
  }
}
