import { distanceMeters } from '../../shared/geo.js';
import type { OrderStatus } from '../orders/state-machine.js';
import { etaSeconds } from '../tracking/eta.js';
import { type Delay, DELAY_REASONS } from './delays.js';
import type { OrderFacts } from './facts.js';

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

const MEANING: Record<OrderStatus, string> = {
  PLACED: 'Your order has been placed and the restaurant has not accepted it yet.',
  ACCEPTED: 'The restaurant has accepted your order and is preparing it.',
  READY: 'Your order is ready at the restaurant.',
  PICKED_UP: 'The rider has your order and is on the way to you.',
  DELIVERED: 'Your order has been delivered.',
  CANCELLED: 'Your order was cancelled.',
};

/** What the model sees when it calls get_order_status. */
export function statusFacts({ order, rider }: OrderFacts, delay: Delay, now = Date.now()) {
  const eta = etaSeconds(order, rider, now);
  const active = order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
  const target = order.status === 'PICKED_UP' ? order.drop : order.pickup;
  return {
    status: order.status,
    meaning: MEANING[order.status],
    payment_status: order.payment_status,
    items: order.items.map(({ name, quantity }) => ({ name, quantity })),
    total_rupees: order.total,
    rider_assigned: order.rider_id !== null,
    ...(active && {
      minutes_until_delivery: Math.ceil(eta! / 60),
      is_late: delay.late,
      ...(rider && {
        rider_km_away_from: order.status === 'PICKED_UP' ? 'customer' : 'restaurant',
        rider_km: Math.round(distanceMeters(rider, target) / 100) / 10,
      }),
    }),
  };
}

/** What the model sees when it calls get_delay_reason. */
export const delayFacts = (delay: Delay) => ({ ...delay, explanation: DELAY_REASONS[delay.reason] });

/** A plain answer made only of facts, for when the model is unavailable or got something wrong. */
export function templateAnswer(facts: OrderFacts, delay: Delay, now = Date.now()): string {
  const { order } = facts;
  const parts: string[] = [MEANING[order.status]];
  if (order.status === 'PLACED' && order.payment_status === 'PENDING') parts.push('It is waiting for payment.');
  if (order.status === 'READY') parts.push(order.rider_id ? 'A rider is on the way to collect it.' : 'We are finding a rider for it.');
  if (order.status === 'CANCELLED' && order.payment_status === 'REFUND_DUE') parts.push('A refund is due.');
  const { minutes_until_delivery: minutes } = statusFacts(facts, delay, now);
  if (minutes !== undefined) parts.push(`It should reach you in about ${plural(minutes, 'minute')}.`);
  if (delay.late) {
    parts.push(`${order.status === 'DELIVERED' ? 'It was' : 'It is running'} about ${plural(delay.late_by_minutes, 'minute')} late.`, DELAY_REASONS[delay.reason]);
  }
  return parts.join(' ');
}

/** Phrases that claim something has happened, and the statuses in which each is true. */
const CLAIMS: { says: RegExp; trueIn: OrderStatus[] }[] = [
  { says: /\b(delivered|arrived)\b/i, trueIn: ['DELIVERED'] },
  { says: /\bcancell?ed\b/i, trueIn: ['CANCELLED'] },
  { says: /\b(picked (it |your order |the order )?up|collected|out for delivery)\b/i, trueIn: ['PICKED_UP', 'DELIVERED'] },
  { says: /\bon (its|the|their) way\b(?! to (the restaurant|collect|pick))/i, trueIn: ['PICKED_UP'] },
  { says: /\bready\b/i, trueIn: ['READY', 'PICKED_UP', 'DELIVERED'] },
];
/** Words that make such a phrase a denial, a condition or a plan instead of a claim. */
const NOT_A_CLAIM = /\b(not|no|never|yet|once|when|until|after|before|if|will|should|expected|estimated|be|can|cannot|unable)\b|n['’]t\b/i;

const numbersIn = (text: string) => (text.match(/\d+(\.\d+)?/g) ?? []).map(Number);

/**
 * Finds a statement in the model's answer that our data does not support, or returns null. It is strict: a good
 * answer wrongly refused costs only some style, because the template says the same thing.
 */
export function findUnsupportedClaim(answer: string, status: OrderStatus, toolOutput: string): string | null {
  for (const sentence of answer.split(/(?<=[.!?])\s+|\n+/)) {
    if (NOT_A_CLAIM.test(sentence)) continue;
    const wrong = CLAIMS.find((claim) => claim.says.test(sentence) && !claim.trueIn.includes(status));
    if (wrong) return `says "${wrong.says.exec(sentence)![0]}" while ${status}`;
  }
  const known = new Set(numbersIn(toolOutput));
  const invented = numbersIn(answer).find((n) => !known.has(n));
  return invented === undefined ? null : `uses the number ${invented}, which no tool returned`;
}
