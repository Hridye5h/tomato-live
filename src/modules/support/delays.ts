import { travelSeconds } from '../../shared/geo.js';
import { OFFLINE_AFTER_MS } from '../locations/store.js';
import { DISPATCH_ALLOWANCE_S, etaSeconds } from '../tracking/eta.js';
import type { OrderFacts } from './facts.js';

/** Each reason, in words a customer can read. */
export const DELAY_REASONS = {
  NOT_LATE: 'The order is on time.',
  PAYMENT_PENDING: 'The payment has not been completed.',
  RESTAURANT_NOT_ACCEPTED: 'The restaurant took too long to accept the order.',
  KITCHEN_DELAY: 'The kitchen took longer than planned.',
  NO_RIDER_AVAILABLE: 'No rider was free nearby.',
  RIDERS_NOT_RESPONDING: 'Nearby riders did not take the order quickly.',
  RIDER_OFFLINE: "We have lost contact with the rider's phone.",
  RIDER_SLOW_TO_PICKUP: 'The rider took longer than planned to collect the order.',
  SLOW_TRANSIT: 'The trip from the restaurant took longer than planned.',
} as const;
export type DelayReason = keyof typeof DELAY_REASONS;

export interface Delay {
  reason: DelayReason;
  late: boolean;
  late_by_minutes: number;
}

/** A minute or two is not worth reporting. */
const TOLERANCE_S = 2 * 60;
const FIND_RIDER_S = 2 * 60;
const COLLECT_S = DISPATCH_ALLOWANCE_S - FIND_RIDER_S;

/**
 * Decides whether an order is late and why. These are rules and not AI, so ops can trust, test and count them.
 * Each stage is compared with the time planned for it, and the stage that overran most is the reason. That also
 * explains orders that are already delivered.
 */
export function classifyDelay({ order, offersMade, rider }: OrderFacts, now = Date.now()): Delay {
  const eta = etaSeconds(order, rider, now);
  if (eta === null) return { reason: 'NOT_LATE', late: false, late_by_minutes: 0 };

  const time = (value: string | null) => (value ? Date.parse(value) : null);
  const expected = time(order.delivered_at) ?? now + eta * 1000;
  const lateBy = (expected - time(order.promised_at)!) / 1000;
  if (lateBy <= TOLERANCE_S) return { reason: 'NOT_LATE', late: false, late_by_minutes: 0 };

  const late = (reason: DelayReason): Delay => ({ reason, late: true, late_by_minutes: Math.round(lateBy / 60) });
  const delivering = order.rider_id !== null && order.status !== 'DELIVERED';
  if (delivering && (!rider || now - rider.at >= OFFLINE_AFTER_MS)) return late('RIDER_OFFLINE');

  const stages: { reason: DelayReason; from: string | null; to: string | null; planned: number }[] = [
    { reason: 'PAYMENT_PENDING', from: order.placed_at, to: order.paid_at, planned: 0 },
    { reason: 'RESTAURANT_NOT_ACCEPTED', from: order.paid_at, to: order.accepted_at, planned: 0 },
    { reason: 'KITCHEN_DELAY', from: order.accepted_at, to: order.ready_at, planned: order.prep_minutes * 60 },
    { reason: offersMade === 0 ? 'NO_RIDER_AVAILABLE' : 'RIDERS_NOT_RESPONDING', from: order.ready_at, to: order.assigned_at, planned: FIND_RIDER_S },
    { reason: 'RIDER_SLOW_TO_PICKUP', from: order.assigned_at, to: order.picked_up_at, planned: COLLECT_S },
    { reason: 'SLOW_TRANSIT', from: order.picked_up_at, to: order.delivered_at, planned: travelSeconds(order.pickup, order.drop) },
  ];
  // Start from the latest stage, so it is the reason when nothing has overrun yet but the forecast is late.
  const started = stages.filter((stage) => stage.from !== null).reverse();
  const overrun = (stage: (typeof stages)[number]) =>
    Math.max(0, ((time(stage.to) ?? now) - time(stage.from)!) / 1000 - stage.planned);
  return late(started.reduce((worst, stage) => (overrun(stage) > overrun(worst) ? stage : worst)).reason);
}
