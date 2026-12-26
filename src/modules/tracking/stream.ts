import { PassThrough } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { LocationStore, Position } from '../locations/store.js';
import type { Order } from '../orders/schemas.js';
import { loadOrder } from '../orders/service.js';
import { ORDER_STATUSES, type OrderStatus } from '../orders/state-machine.js';
import { etaSeconds } from './eta.js';
import type { TrackingFeed } from './feed.js';

export const REFRESH_EVERY_MS = 15_000;

export interface StreamDeps {
  pool: pg.Pool;
  store: LocationStore;
  feed: TrackingFeed;
  logger: FastifyBaseLogger;
  refreshEveryMs?: number;
}

// Statuses only ever move forward in this list.
const rank = (status: OrderStatus) => ORDER_STATUSES.indexOf(status);
const isStatus = (type: string): type is OrderStatus => (ORDER_STATUSES as readonly string[]).includes(type);
const isFinal = (status: OrderStatus) => status === 'DELIVERED' || status === 'CANCELLED';

/** What a client sees. Every event carries all of it, so a missed event is corrected by the next one. */
export function trackingState(order: Order, position: Position | null, now = Date.now()) {
  const final = isFinal(order.status);
  const eta = etaSeconds(order, position, now);
  return {
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    // Once the order is finished, where the rider goes next is nobody's business.
    location: position && !final ? { lat: position.lat, lng: position.lng, updated_at: new Date(position.at).toISOString() } : null,
    eta_seconds: eta,
    eta_at: final || eta === null ? order.delivered_at : new Date(now + eta * 1000).toISOString(),
  };
}

/** One client's live view of one order, as server-sent events. */
export class OrderStream {
  readonly output = new PassThrough();
  private position: Position | null = null;
  private riderId: string | null = null;
  private offRider: () => void = () => {};
  private readonly offOrder: () => void;
  private readonly timer: NodeJS.Timeout;
  private slow = false;
  /** Work that reads the database runs one at a time, so events leave in the order things happened. */
  private tasks: Promise<void> = Promise.resolve();

  /** `order` may already be out of date: the first event is sent from a fresh read. */
  constructor(private readonly deps: StreamDeps, private order: Order) {
    // Listen first and read second. The other way round, a change in between would be missed.
    this.offOrder = deps.feed.onOrder(order.id, (type) => {
      if (isStatus(type) || type === 'ASSIGNED') this.run(() => this.onChange(type));
    });
    this.timer = setInterval(() => this.run(() => this.refresh()), deps.refreshEveryMs ?? REFRESH_EVERY_MS);
    this.output.on('drain', () => (this.slow = false));
    this.output.on('close', () => this.stop());
    this.run(() => this.refresh(true));
  }

  /** Ends the response. The client reconnects unless the order is finished. */
  end(): void {
    this.stop();
    this.output.end();
  }

  private stop(): void {
    clearInterval(this.timer);
    this.offOrder();
    this.offRider();
  }

  private get closed(): boolean {
    return this.output.writableEnded || this.output.destroyed;
  }

  private run(task: () => Promise<void>): void {
    this.tasks = this.tasks
      .then(async () => {
        if (!this.closed) await task();
      })
      .catch((err: unknown) => this.deps.logger.error({ err, order_id: this.order.id }, 'tracking update failed'));
  }

  private async onChange(type: OrderStatus | 'ASSIGNED'): Promise<void> {
    const sent = this.order.status;
    // Already covered by a snapshot that was read after this change.
    if (type === 'ASSIGNED' ? this.riderId !== null : rank(type) <= rank(sent)) return;
    const latest = await loadOrder(this.deps.pool, this.order.id);
    // The order may have moved on again, but clients should see every step as it was.
    const status = type === 'ASSIGNED' ? sent : type;
    const riderKnown = type === 'ASSIGNED' || this.riderId !== null || rank(status) >= rank('PICKED_UP');
    await this.show('status', { ...latest, status, rider_id: riderKnown ? latest.rider_id : null });
  }

  private async refresh(first = false): Promise<void> {
    const latest = await loadOrder(this.deps.pool, this.order.id);
    const missedChange = !first && latest.status !== this.order.status;
    await this.show(missedChange ? 'status' : 'snapshot', latest);
  }

  private async show(event: 'snapshot' | 'status', order: Order): Promise<void> {
    this.order = order;
    if (order.rider_id && order.rider_id !== this.riderId && !isFinal(order.status)) await this.followRider(order.rider_id);
    if (this.closed) return;
    this.send(event);
    if (isFinal(order.status)) this.end();
  }

  private async followRider(riderId: string): Promise<void> {
    this.riderId = riderId;
    const { off, ready } = this.deps.feed.onRider(riderId, (position) => this.moved(position));
    this.offRider = off;
    // The client may have left while the order was being read, after stop() had already run.
    if (this.closed) return off();
    const readPosition = () => this.deps.store.position(riderId);
    // Without Redis the stream still shows status, so neither read may fail it.
    this.position = await readPosition().catch(() => null);
    // Covers a ping that arrived between the read above and the subscription.
    ready
      .then(readPosition)
      .then((position) => position && this.moved(position))
      .catch((err: unknown) => this.deps.logger.error({ err }, 'could not follow rider'));
  }

  private moved(position: Position): void {
    if (this.closed || (this.position && position.at <= this.position.at)) return;
    this.position = position;
    // A client that cannot keep up skips positions instead of filling our memory.
    if (!this.slow) this.send('location');
  }

  private send(event: 'snapshot' | 'status' | 'location'): void {
    const state = trackingState(this.order, this.position);
    this.slow = !this.output.write(`event: ${event}\ndata: ${JSON.stringify(state)}\n\n`);
  }
}
