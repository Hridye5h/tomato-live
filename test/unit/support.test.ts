import { expect, test } from 'vitest';
import type { Order } from '../../src/modules/orders/schemas.js';
import { ORDER_STATUSES, type OrderStatus } from '../../src/modules/orders/state-machine.js';
import { findUnsupportedClaim, statusFacts, templateAnswer } from '../../src/modules/support/answer.js';
import { classifyDelay, DELAY_REASONS } from '../../src/modules/support/delays.js';
import type { OrderFacts } from '../../src/modules/support/facts.js';

const now = Date.parse('2026-12-26T12:00:00Z');
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const pickup = { lat: 12.97, lng: 77.59 };

/** Times are minutes ago. The order was promised 34 minutes after it was placed: 15 cooking, 10 for the rider, 9 on the road. */
function facts(at: Partial<Record<'placed' | 'paid' | 'accepted' | 'ready' | 'assigned' | 'picked_up' | 'delivered' | 'cancelled', number>>, more: { offersMade?: number; riderSeen?: number | null } = {}): OrderFacts {
  const time = (minutes?: number) => (minutes === undefined ? null : ago(minutes));
  const status: OrderStatus =
    at.cancelled !== undefined ? 'CANCELLED' : at.delivered !== undefined ? 'DELIVERED' : at.picked_up !== undefined ? 'PICKED_UP' : at.ready !== undefined ? 'READY' : at.accepted !== undefined ? 'ACCEPTED' : 'PLACED';
  const seen = more.riderSeen === undefined ? 0 : more.riderSeen;
  return {
    order: {
      id: 'order', customer_id: 'c', restaurant_id: 'r', rider_id: at.assigned === undefined ? null : 'rider', status, total: 250,
      payment_status: at.paid === undefined ? 'PENDING' : at.cancelled === undefined ? 'PAID' : 'REFUND_DUE',
      items: [{ name: 'Pizza', quantity: 2, price: 125 }], pickup, drop: { lat: 12.99, lng: 77.59 }, prep_minutes: 15,
      promised_at: ago((at.placed ?? 0) - 34), placed_at: time(at.placed), paid_at: time(at.paid), accepted_at: time(at.accepted), ready_at: time(at.ready),
      assigned_at: time(at.assigned), picked_up_at: time(at.picked_up), delivered_at: time(at.delivered), cancelled_at: time(at.cancelled),
    } satisfies Order,
    offersMade: more.offersMade ?? (at.assigned === undefined ? 0 : 1),
    rider: at.assigned === undefined || seen === null ? null : { ...pickup, at: now - seen * 1000 },
  };
}
const reason = (...args: Parameters<typeof facts>) => classifyDelay(facts(...args), now).reason;

test('an order that keeps to its plan is not late at any stage', () => {
  for (const f of [
    facts({ placed: 1 }),
    facts({ placed: 11, paid: 10.5, accepted: 10 }),
    facts({ placed: 17, paid: 16, accepted: 16, ready: 1 }),
    facts({ placed: 20, paid: 19.5, accepted: 19, ready: 4, assigned: 3 }),
    facts({ placed: 26, paid: 25.5, accepted: 25, ready: 10, assigned: 9, picked_up: 1 }),
    facts({ placed: 100, paid: 99, accepted: 99, ready: 84, assigned: 83, picked_up: 77, delivered: 68 }), // finished on time long ago
    facts({ placed: 500, paid: 499, cancelled: 400 }),
  ]) expect(classifyDelay(f, now), f.order.status).toEqual({ reason: 'NOT_LATE', late: false, late_by_minutes: 0 });
});

test('a late order is blamed on the stage that overran most', () => {
  expect(reason({ placed: 20 })).toBe('PAYMENT_PENDING');
  expect(reason({ placed: 21, paid: 20 })).toBe('RESTAURANT_NOT_ACCEPTED');
  expect(reason({ placed: 41, paid: 40.5, accepted: 40 })).toBe('KITCHEN_DELAY');
  expect(reason({ placed: 31, paid: 30.5, accepted: 30, ready: 15 })).toBe('NO_RIDER_AVAILABLE');
  expect(reason({ placed: 31, paid: 30.5, accepted: 30, ready: 15 }, { offersMade: 4 })).toBe('RIDERS_NOT_RESPONDING');
  expect(reason({ placed: 46, paid: 45.5, accepted: 45, ready: 30, assigned: 29 })).toBe('RIDER_SLOW_TO_PICKUP');
  expect(reason({ placed: 56, paid: 55.5, accepted: 55, ready: 40, assigned: 39, picked_up: 33 })).toBe('SLOW_TRANSIT');
});

test('an earlier stage stays the reason after the order has moved on, even when delivered', () => {
  expect(reason({ placed: 61, paid: 60.5, accepted: 60, ready: 5, assigned: 4 })).toBe('KITCHEN_DELAY');
  const delivered = classifyDelay(facts({ placed: 90, paid: 89.5, accepted: 89, ready: 40, assigned: 39, picked_up: 33, delivered: 24 }), now);
  expect(delivered).toEqual({ reason: 'KITCHEN_DELAY', late: true, late_by_minutes: 32 });
});

test('a silent rider is the reason only while they have a late order', () => {
  const late = { placed: 56, paid: 55.5, accepted: 55, ready: 40, assigned: 39, picked_up: 33 };
  expect(reason(late, { riderSeen: 59 })).toBe('SLOW_TRANSIT');
  expect(reason(late, { riderSeen: 60 })).toBe('RIDER_OFFLINE');
  expect(reason(late, { riderSeen: null })).toBe('RIDER_OFFLINE');
  expect(reason({ ...late, delivered: 1 }, { riderSeen: null })).toBe('SLOW_TRANSIT');
});

test('the template states the real status and never contradicts our own check', () => {
  const all = [
    facts({ placed: 1 }), facts({ placed: 60 }), facts({ placed: 30, paid: 29 }), facts({ placed: 60, paid: 59, accepted: 58 }),
    facts({ placed: 60, paid: 59, accepted: 58, ready: 30 }), facts({ placed: 60, paid: 59, accepted: 58, ready: 30, assigned: 20 }),
    facts({ placed: 60, paid: 59, accepted: 58, ready: 30, assigned: 20, picked_up: 5 }),
    facts({ placed: 90, paid: 89, accepted: 88, ready: 40, assigned: 39, picked_up: 33, delivered: 24 }), facts({ placed: 60, paid: 59, cancelled: 50 }),
  ];
  expect(new Set(all.map((f) => f.order.status))).toEqual(new Set(ORDER_STATUSES));
  for (const f of all) {
    const delay = classifyDelay(f, now);
    const answer = templateAnswer(f, delay, now);
    const known = JSON.stringify([statusFacts(f, delay, now), delay]);
    expect(findUnsupportedClaim(answer, f.order.status, known), answer).toBeNull();
    expect(answer.includes(DELAY_REASONS[delay.reason])).toBe(delay.late);
  }
});

test.each<[string, OrderStatus]>([
  ['Your order was delivered.', 'PICKED_UP'],
  ['Good news! It has already arrived.', 'READY'],
  ['Your order is on its way to you.', 'ACCEPTED'],
  ['The rider has picked up your order.', 'READY'],
  ['Your food is ready.', 'ACCEPTED'],
  ['Your order has been cancelled.', 'PLACED'],
  ['It is not cancelled. It was delivered.', 'READY'], // a denial does not excuse the next sentence
  ['It will reach you in 5 minutes.', 'PICKED_UP'],
])('catches the unsupported claim in "%s" while %s', (answer, status) => {
  expect(findUnsupportedClaim(answer, status, '{"minutes_until_delivery":12}')).not.toBeNull();
});

test.each<[string, OrderStatus]>([
  ['Your order is on its way and should reach you in about 12 minutes.', 'PICKED_UP'],
  ["It hasn't been delivered yet.", 'PICKED_UP'],
  ['It hasn’t been picked up yet. A rider is on the way to the restaurant.', 'READY'],
  ['You will get a message once it is delivered.', 'ACCEPTED'],
  ['Our records show it was delivered.', 'DELIVERED'],
])('allows "%s" while %s', (answer, status) => {
  expect(findUnsupportedClaim(answer, status, '{"minutes_until_delivery":12}')).toBeNull();
});
