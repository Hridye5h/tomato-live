import { expect, test } from 'vitest';
import { assertTransition, ORDER_STATUSES } from '../../src/modules/orders/state-machine.js';
import type { Role } from '../../src/shared/auth.js';
import { AppError } from '../../src/shared/errors.js';

const ROLES: Role[] = ['customer', 'restaurant', 'rider', 'admin'];

// Written out separately from the code's own table, so a wrong edit there fails here.
const LEGAL: Record<string, Role[]> = {
  'PLACED ACCEPTED': ['restaurant', 'admin'],
  'PLACED CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED READY': ['restaurant', 'admin'],
  'ACCEPTED CANCELLED': ['restaurant', 'admin'],
  'READY PICKED_UP': ['rider', 'admin'],
  'READY CANCELLED': ['admin'],
  'PICKED_UP DELIVERED': ['rider', 'admin'],
};

function outcome(facts: Parameters<typeof assertTransition>[0]): string {
  try {
    assertTransition(facts);
    return 'ok';
  } catch (error) {
    return error instanceof AppError ? error.code : 'crash';
  }
}

test('all 36 status pairs, for all 4 roles', () => {
  for (const from of ORDER_STATUSES) {
    for (const to of ORDER_STATUSES) {
      for (const role of ROLES) {
        const roles = LEGAL[`${from} ${to}`];
        const expected = !roles ? 'ILLEGAL_TRANSITION' : roles.includes(role) ? 'ok' : 'FORBIDDEN';
        const actual = outcome({ from, to, role, isPaid: true, hasRider: true });
        expect(`${role}: ${from} -> ${to} = ${actual}`).toBe(`${role}: ${from} -> ${to} = ${expected}`);
      }
    }
  }
});

test('not even an admin can accept an unpaid order or pick up without a rider', () => {
  const admin = { role: 'admin', isPaid: false, hasRider: false } as const;
  expect(outcome({ ...admin, from: 'PLACED', to: 'ACCEPTED' })).toBe('PAYMENT_REQUIRED');
  expect(outcome({ ...admin, from: 'READY', to: 'PICKED_UP' })).toBe('NO_RIDER_ASSIGNED');
});
