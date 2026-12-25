import type { Role } from '../../shared/auth.js';
import { AppError } from '../../shared/errors.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Every legal move and who may make it. A move that is not listed is illegal. Admins may make any legal move. */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant'], CANCELLED: ['customer', 'restaurant'] },
  ACCEPTED: { READY: ['restaurant'], CANCELLED: ['restaurant'] },
  READY: { PICKED_UP: ['rider'], CANCELLED: [] },
  PICKED_UP: { DELIVERED: ['rider'] },
  DELIVERED: {},
  CANCELLED: {},
};

export interface TransitionFacts {
  from: OrderStatus;
  to: OrderStatus;
  role: Role;
  isPaid: boolean;
  hasRider: boolean;
}

/** Throws if the move is not allowed. Pure, so every case can be tested without a database. */
export function assertTransition({ from, to, role, isPaid, hasRider }: TransitionFacts): void {
  const allowedRoles = TRANSITIONS[from][to];
  if (!allowedRoles) {
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot go from ${from} to ${to}`, {
      from,
      to,
      allowed: Object.keys(TRANSITIONS[from]),
    });
  }
  if (role !== 'admin' && !allowedRoles.includes(role)) {
    throw new AppError(403, 'FORBIDDEN', `A ${role} cannot move an order from ${from} to ${to}`);
  }
  if (to === 'ACCEPTED' && !isPaid) {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'The order has not been paid yet');
  }
  if (to === 'PICKED_UP' && !hasRider) {
    throw new AppError(409, 'NO_RIDER_ASSIGNED', 'No rider has accepted this order yet');
  }
}
