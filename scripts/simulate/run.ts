import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Order } from '../../src/modules/orders/schemas.js';
import type { OrderStatus } from '../../src/modules/orders/state-machine.js';
import { TEST_LOGINS, TEST_PASSWORD } from '../../src/seed.js';
import { type Point, randomPointNear } from '../../src/shared/geo.js';
import { ApiClient, describe } from './client.js';
import { Ledger } from './ledger.js';

const POLL_EVERY_MS = 1_000;
/** An offer lasts 30 seconds from before we first see it, so by now it has certainly run out. */
const LATE_MS = 31_000;
const RIDER_SPREAD_M = 1_000;
const DROP_SPREAD_M = 1_500;
const MAX_PER_REQUEST = 500; // the eval hook's limit
const ORDERS_PER_RESTAURANT = 30;
/** Customers should see the last delivery within this time. */
const LAST_EVENTS_MS = 5_000;

export interface SimulationOptions {
  baseUrl: string;
  riders: number;
  orders: number;
  /** Orders are placed evenly over this time. */
  windowSeconds: number;
  /** How long to wait for the last orders after that. */
  settleSeconds: number;
  riderCapacity: number;
  /** Average time to ride to the restaurant, and again to the customer. */
  legSeconds: number;
  /** How often each rider sends their location. */
  pingSeconds: number;
  /** Share of offers that riders leave unanswered, then accept too late. */
  ignoreRate: number;
  declineRate: number;
  /** Stops early and tidies up. */
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}

export interface SimulationResult {
  orderIds: string[];
  delivered: number;
  seconds: number;
  /** Broken promises and failed steps. Empty means the server passed. */
  violations: string[];
  serverErrors: number;
  lostRequests: number;
  refusals: Record<string, number>;
  ignoredOffers: number;
  lateAcceptsRefused: number;
  declinedOffers: number;
  repeatedOrders: number;
  streams: { peakOpen: number; reconnects: number; sawDelivery: number };
  /** Milliseconds, sorted. */
  latencyMs: number[];
  readyToAcceptedMs: number[];
  pingToCustomerMs: number[];
}

interface Actor {
  id: string;
  token: string;
}
interface TrackingEvent {
  type: string;
  status: OrderStatus;
  location: Point | null;
}

const between = (min: number, max: number) => min + Math.random() * (max - min);
const chance = (rate: number) => Math.random() < rate;
const pick = <T>(list: readonly T[], i: number) => list[i % list.length]!;
const spot = (p: Point) => `${p.lat},${p.lng}`;

/** A rider on a straight line between two points. */
class Journey {
  private from: Point;
  private to: Point;
  private startedAt = 0;
  private durationMs = 1;

  constructor(start: Point) {
    this.from = this.to = start;
  }

  position(now = Date.now()): Point {
    const share = Math.min(1, (now - this.startedAt) / this.durationMs);
    return {
      lat: this.from.lat + (this.to.lat - this.from.lat) * share,
      lng: this.from.lng + (this.to.lng - this.from.lng) * share,
    };
  }

  start(to: Point, durationMs: number): void {
    this.from = this.position();
    this.to = to;
    this.startedAt = Date.now();
    this.durationMs = durationMs;
  }
}

/** Plays customers, restaurants and moving riders against a running server, over HTTP only. */
export async function simulate(options: SimulationOptions): Promise<SimulationResult> {
  const { riders: riderCount, orders: orderCount, legSeconds, ignoreRate, declineRate, onProgress = () => {} } = options;
  const api = new ApiClient(options.baseUrl);
  const startedAt = Date.now();

  // Mid-ocean, and somewhere new each time: riders only get offers within 10 km, so runs cannot mix with
  // each other or with anyone else using the server.
  const near: Point = { lat: between(-55, -35), lng: between(-140, -100) };
  const restaurantCount = Math.ceil(orderCount / ORDERS_PER_RESTAURANT);
  const actors = await api.expect<{ riders: (Actor & { capacity: number })[]; restaurants: Actor[]; customers: Actor[] }>(
    'POST', '/api/eval/actors', undefined,
    { riders: riderCount, restaurants: restaurantCount, customers: Math.min(orderCount, MAX_PER_REQUEST), near, rider_capacity: options.riderCapacity },
  );

  const ledger = new Ledger(new Map(actors.riders.map((r) => [r.id, r.capacity])));
  const orders = new Map<string, Order>();
  const delivered = new Set<string>();
  const readyAt = new Map<string, number>();
  const pingedAt = new Map<string, number>();
  const failures: string[] = [];
  const readyToAcceptedMs: number[] = [];
  const pingToCustomerMs: number[] = [];
  const counts = { ignoredOffers: 0, lateAcceptsRefused: 0, declinedOffers: 0, repeatedOrders: 0 };
  const streams = { open: 0, peakOpen: 0, reconnects: 0, sawDelivery: 0 };

  const over = new AbortController();
  const hangUp = new AbortController(); // later than `over`, so customers can see the last deliveries
  const following: Promise<void>[] = [];
  const stop = () => over.abort();
  options.signal?.addEventListener('abort', stop);
  if (options.signal?.aborted) stop();
  /** Resolves early when the run is over, so loops only need to check `over`. */
  const sleep = (ms: number) => delay(ms, undefined, { signal: over.signal }).catch(() => undefined);
  /** One failed step is reported and must not stop everyone else. */
  const attempt = (name: string, work: Promise<unknown>) =>
    work.catch((error: unknown) => {
      if (!over.signal.aborted) failures.push(`${name}: ${describe(error)}`);
    });

  async function move(orderId: string, by: Actor, status: OrderStatus): Promise<void> {
    const reply = await api.call('POST', `/api/orders/${orderId}/status`, by.token, { status });
    // After a lost answer the first attempt may have worked, and then the repeat is refused.
    if (reply.status < 300 || (reply.attempts > 1 && reply.status === 409)) return;
    throw new Error(`could not set ${status}: ${reply.status} ${JSON.stringify(reply.body)}`);
  }

  // ---- Customers and restaurants ----

  async function placeOrder(i: number): Promise<void> {
    await sleep((i / orderCount) * options.windowSeconds * 1000);
    if (over.signal.aborted) return;
    const customer = pick(actors.customers, i);
    const restaurant = pick(actors.restaurants, i);
    const key = { 'idempotency-key': randomUUID() };
    const body = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Tomato soup', quantity: 1 + (i % 3), price: 120 }],
      drop: randomPointNear(near, DROP_SPREAD_M),
    };
    // An impatient customer presses the button twice.
    const presses = chance(0.1) ? 2 : 1;
    if (presses === 2) counts.repeatedOrders++;
    const placed = await Promise.all(
      Array.from({ length: presses }, () => api.expect<Order>('POST', '/api/orders', customer.token, body, key)),
    );
    for (const order of placed) orders.set(order.id, order);
    ledger.sameKey(placed.map((o) => o.id));

    const { id } = placed[0]!;
    following.push(follow(id, customer));
    await api.expect('POST', `/api/payments/mock/${id}/pay`, customer.token);
    await move(id, restaurant, 'ACCEPTED');
    await sleep(between(500, 2_000));
    // Set before asking, because a rider may accept before the answer gets back here.
    readyAt.set(id, Date.now());
    await move(id, restaurant, 'READY');
  }

  /** Follows one order live, as the customer's app would, and reconnects if the connection drops. */
  async function follow(orderId: string, customer: Actor): Promise<void> {
    const seen: OrderStatus[] = [];
    for (let connection = 0; !hangUp.signal.aborted; connection++) {
      if (connection > 0) {
        streams.reconnects++;
        await delay(1_000);
      }
      try {
        const res = await fetch(`${options.baseUrl}/api/orders/${orderId}/track`, {
          headers: { authorization: `Bearer ${customer.token}` },
          signal: hangUp.signal,
        });
        if (!res.ok || !res.body) {
          await res.body?.cancel();
          continue;
        }
        streams.peakOpen = Math.max(streams.peakOpen, ++streams.open);
        try {
          for await (const event of readEvents(res.body)) {
            if (seen.at(-1) !== event.status) seen.push(event.status);
            // Other events repeat the last known position, which may be old.
            const sentAt = event.type === 'location' && event.location && pingedAt.get(spot(event.location));
            if (sentAt) pingToCustomerMs.push(Date.now() - sentAt);
          }
        } finally {
          streams.open--;
        }
      } catch {
        // The connection dropped: connect again.
      }
      if (seen.at(-1) === 'DELIVERED') break;
    }
    ledger.tracked(orderId, seen);
    if (seen.at(-1) === 'DELIVERED') streams.sawDelivery++;
    else if (delivered.has(orderId)) failures.push(`Tracking missed the delivery of order ${orderId}: it showed ${seen.join(', ') || 'nothing'}`);
  }

  // ---- Riders ----

  async function ride(rider: Actor): Promise<void> {
    const journey = new Journey(randomPointNear(near, RIDER_SPREAD_M));
    const answered = new Set<string>();
    let trips = Promise.resolve<unknown>(undefined);

    const ping = async () => {
      await sleep(between(0, options.pingSeconds * 1000));
      while (!over.signal.aborted) {
        const point = journey.position();
        pingedAt.set(spot(point), Date.now());
        await attempt('Location ping', api.expect('POST', `/api/riders/${rider.id}/location`, rider.token, point));
        await sleep(options.pingSeconds * 1000);
      }
    };

    const travel = async (to: Point) => {
      const durationMs = legSeconds * 1000 * between(0.5, 1.5);
      journey.start(to, durationMs);
      await sleep(durationMs);
    };

    const deliver = async (order: Order) => {
      await travel(order.pickup);
      if (over.signal.aborted) return;
      await move(order.id, rider, 'PICKED_UP');
      await travel(order.drop);
      if (over.signal.aborted) return;
      ledger.delivering(order.id, rider.id);
      await move(order.id, rider, 'DELIVERED');
      delivered.add(order.id);
      if (delivered.size === orderCount) stop();
    };

    const answer = async (offerId: string, orderId: string) => {
      const send = (verb: 'accept' | 'decline') => api.call('POST', `/api/riders/${rider.id}/offers/${offerId}/${verb}`, rider.token);
      const choice = Math.random();
      if (choice < ignoreRate) {
        counts.ignoredOffers++;
        await sleep(LATE_MS);
        if (over.signal.aborted) return;
        if ((await send('accept')).status < 300) ledger.lateAccept(orderId, rider.id);
        else counts.lateAcceptsRefused++;
        return;
      }
      await sleep(between(200, 2_000));
      if (over.signal.aborted) return;
      if (choice < ignoreRate + declineRate) {
        counts.declinedOffers++;
        await send('decline');
        return;
      }
      // Some riders tap twice. The same rider winning twice is fine.
      const replies = await Promise.all(chance(0.1) ? [send('accept'), send('accept')] : [send('accept')]);
      if (!replies.some((r) => r.status < 300)) return; // refused: the server offers the order to someone else
      ledger.accepted(orderId, rider.id);
      const ready = readyAt.get(orderId);
      if (ready) readyToAcceptedMs.push(Date.now() - ready);
      const order = orders.get(orderId);
      if (!order) throw new Error('the offer was for an order that is not part of this run');
      trips = trips.then(() => attempt(`Delivering order ${orderId}`, deliver(order)));
    };

    const watchOffers = async () => {
      await sleep(between(0, POLL_EVERY_MS));
      while (!over.signal.aborted) {
        const heldBefore = ledger.holding(rider.id);
        await attempt('Reading offers', (async () => {
          const { offers } = await api.expect<{ offers: { offer_id: string; order_id: string }[] }>(
            'GET', `/api/riders/${rider.id}/offers`, rider.token,
          );
          ledger.offered(rider.id, offers.map((o) => o.order_id), heldBefore);
          for (const { offer_id, order_id } of offers) {
            if (answered.has(offer_id)) continue;
            answered.add(offer_id);
            void attempt(`Answering the offer of order ${order_id}`, answer(offer_id, order_id));
          }
        })());
        await sleep(POLL_EVERY_MS);
      }
    };

    await Promise.all([ping(), watchOffers()]);
    await trips;
  }

  // ---- The run ----

  const progress = setInterval(() => {
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    onProgress(`${seconds}s: ${orders.size} placed, ${ledger.assignedCount} assigned, ${delivered.size} delivered`);
  }, 10_000);
  const deadline = setTimeout(stop, (options.windowSeconds + options.settleSeconds) * 1000);

  try {
    const riding = actors.riders.map(ride);
    await Promise.all(Array.from({ length: orderCount }, (_, i) => attempt(`Placing order ${i + 1}`, placeOrder(i))));
    await Promise.all(riding);
    const lastCall = setTimeout(() => hangUp.abort(), LAST_EVENTS_MS);
    await Promise.all(following);
    clearTimeout(lastCall);
  } finally {
    stop();
    hangUp.abort();
    clearInterval(progress);
    clearTimeout(deadline);
    options.signal?.removeEventListener('abort', stop);
  }
  const seconds = (Date.now() - startedAt) / 1000;

  const unfinished: string[] = [];
  await Promise.all(
    [...orders.values()].map((order, i) =>
      attemptFinal(`Reading order ${order.id}`, async () => {
        const customer = actors.customers.find((c) => c.id === order.customer_id) ?? pick(actors.customers, i);
        const latest = await api.expect<Order>('GET', `/api/orders/${order.id}`, customer.token);
        ledger.finished(order.id, latest.status, latest.rider_id);
        if (['PLACED', 'ACCEPTED', 'READY'].includes(latest.status)) unfinished.push(order.id);
      }),
    ),
  );
  if (orders.size < orderCount) failures.push(`Only ${orders.size} of ${orderCount} orders were placed`);
  await cancelAll(unfinished);

  return {
    orderIds: [...orders.keys()],
    delivered: delivered.size,
    seconds,
    violations: [...ledger.violations, ...failures],
    serverErrors: api.serverErrors,
    lostRequests: api.lostRequests,
    refusals: Object.fromEntries(api.refusals),
    ...counts,
    streams: { peakOpen: streams.peakOpen, reconnects: streams.reconnects, sawDelivery: streams.sawDelivery },
    latencyMs: sorted(api.latenciesMs),
    readyToAcceptedMs: sorted(readyToAcceptedMs),
    pingToCustomerMs: sorted(pingToCustomerMs),
  };

  async function attemptFinal(name: string, work: () => Promise<void>): Promise<void> {
    await work().catch((error: unknown) => failures.push(`${name}: ${describe(error)}`));
  }

  /** The server would look for riders for abandoned orders forever. Only an admin may cancel a READY order. */
  async function cancelAll(orderIds: string[]): Promise<void> {
    if (orderIds.length === 0) return;
    await attemptFinal(`Cancelling ${orderIds.length} unfinished orders`, async () => {
      const { email } = TEST_LOGINS.find((login) => login.role === 'admin')!;
      const { token } = await api.expect<{ token: string }>('POST', '/api/auth/login', undefined, { email, password: TEST_PASSWORD });
      for (const id of orderIds) await move(id, { id: '', token }, 'CANCELLED');
      onProgress(`Cancelled ${orderIds.length} unfinished orders`);
    });
  }
}

const sorted = (values: number[]) => values.sort((a, b) => a - b);

/** Reads server-sent events as they arrive. */
export async function* readEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<TrackingEvent> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!;
    for (const part of parts) {
      const lines = part.split('\n');
      const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
      const data = field('data');
      if (data) yield { ...(JSON.parse(data) as Omit<TrackingEvent, 'type'>), type: field('event') ?? 'message' };
    }
  }
}
