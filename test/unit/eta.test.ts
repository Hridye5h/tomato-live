import { expect, test } from 'vitest';
import { etaSeconds } from '../../src/modules/tracking/eta.js';
import { ORDER_STATUSES, type OrderStatus } from '../../src/modules/orders/state-machine.js';
import { hideToken } from '../../src/shared/logger.js';

const now = Date.parse('2026-12-26T12:00:00Z');
const pickup = { lat: 12.97, lng: 77.59 };
const drop = { lat: 12.99, lng: 77.59 }; // 2.2 km away, about 8.7 minutes by road
const order = (status: OrderStatus, acceptedMinutesAgo = 0) => ({
  status, pickup, drop, prep_minutes: 15, accepted_at: new Date(now - acceptedMinutesAgo * 60_000).toISOString(),
});
const minutes = (status: OrderStatus, rider: typeof pickup | null = null, acceptedMinutesAgo = 0) =>
  etaSeconds(order(status, acceptedMinutesAgo), rider, now)! / 60;

test('the estimate covers every step still to come', () => {
  expect(minutes('PLACED')).toBeCloseTo(15 + 10 + 8.7, 0);
  expect(minutes('ACCEPTED', null, 5)).toBeCloseTo(10 + 10 + 8.7, 0);
  expect(minutes('ACCEPTED', null, 60)).toBeCloseTo(10 + 8.7, 0); // late cooking never counts below zero
  expect(minutes('READY')).toBeCloseTo(10 + 8.7, 0);
  expect(minutes('READY', pickup)).toBeCloseTo(2 + 8.7, 0);
  expect(minutes('PICKED_UP', pickup)).toBeCloseTo(8.7, 0);
  expect(minutes('PICKED_UP')).toBeCloseTo(8.7, 0); // position unknown
  expect(minutes('DELIVERED')).toBe(0);
  expect(etaSeconds(order('CANCELLED'), null, now)).toBeNull();
});

test('it falls as the rider approaches, and is always a whole number of seconds', () => {
  const etas = [0, 0.25, 0.5, 0.75, 1].map((part) => etaSeconds(order('PICKED_UP'), { lat: 12.97 + 0.02 * part, lng: 77.59 }, now)!);
  expect(etas).toEqual([...etas].sort((a, b) => b - a));
  expect(etas.at(-1)).toBe(0);
  for (const status of ORDER_STATUSES) expect(Number.isInteger(etaSeconds(order(status), pickup, now) ?? 0)).toBe(true);
});

test('tokens in URLs never reach the logs', () => {
  expect(hideToken('/api/orders/1/track?a=1&token=abc.def.ghi&b=2')).toBe('/api/orders/1/track?a=1&token=[hidden]&b=2');
  expect(hideToken('/api/orders/1')).toBe('/api/orders/1');
});
