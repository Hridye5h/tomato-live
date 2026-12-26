import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { type Position, riderChannel } from '../locations/store.js';
import { ORDER_CHANNEL } from '../orders/service.js';

const RECONNECT_MS = 1_000;

type Listener<T> = (message: T) => void;

class Listeners<T> {
  private readonly byKey = new Map<string, Set<Listener<T>>>();

  /** Returns true if this is the first listener for the key. */
  add(key: string, listener: Listener<T>): boolean {
    const existing = this.byKey.get(key);
    if (existing) existing.add(listener);
    else this.byKey.set(key, new Set([listener]));
    return !existing;
  }

  /** Returns true if that was the last listener for the key. */
  remove(key: string, listener: Listener<T>): boolean {
    const listeners = this.byKey.get(key);
    if (!listeners?.delete(listener) || listeners.size > 0) return false;
    this.byKey.delete(key);
    return true;
  }

  emit(key: string, message: T): void {
    for (const listener of this.byKey.get(key) ?? []) listener(message);
  }
}

/**
 * Passes order changes and rider positions to the streams in this process. All streams share one Postgres and
 * one Redis connection. A message can be lost while either reconnects, so streams also refresh by themselves.
 */
export class TrackingFeed {
  private readonly orders = new Listeners<string>();
  private readonly riders = new Listeners<Position>();
  private readonly subscribed = new Map<string, Promise<unknown>>();
  private client: pg.Client | undefined;
  private retry: NodeJS.Timeout | undefined;
  private closed = false;

  /** `subscriber` must be a connection of its own: Redis allows nothing else on one that is subscribed. */
  constructor(private readonly deps: { databaseUrl: string; subscriber: Redis; logger: FastifyBaseLogger }) {
    deps.subscriber.on('message', (channel: string, message: string) => {
      this.riders.emit(channel, JSON.parse(message) as Position);
    });
  }

  /** Starts listening to Postgres. If that fails it keeps trying in the background, so the server can still start. */
  async start(): Promise<void> {
    if (this.closed) return;
    const client = new pg.Client({ connectionString: this.deps.databaseUrl, connectionTimeoutMillis: 5_000 });
    this.client = client;
    let lost = false;
    const reconnect = (err?: Error) => {
      if (lost || this.closed) return;
      lost = true;
      this.deps.logger.error({ err }, 'order change listener disconnected');
      client.end().catch(() => undefined);
      this.retry = setTimeout(() => void this.start(), RECONNECT_MS);
    };
    client.on('error', reconnect);
    client.on('end', () => reconnect());
    client.on('notification', ({ payload = '' }) => {
      const [orderId = '', type = ''] = payload.split(' ');
      this.orders.emit(orderId, type);
    });
    try {
      await client.connect();
      await client.query(`LISTEN ${ORDER_CHANNEL}`);
    } catch (error) {
      reconnect(error as Error);
    }
  }

  /** Calls back with the type of each new event of this order, in the order they were committed. */
  onOrder(orderId: string, listener: Listener<string>): () => void {
    this.orders.add(orderId, listener);
    return () => this.orders.remove(orderId, listener);
  }

  /** Positions sent before `ready` resolves may be missed. */
  onRider(riderId: string, listener: Listener<Position>): { off: () => void; ready: Promise<unknown> } {
    const { subscriber } = this.deps;
    const channel = riderChannel(riderId);
    if (this.riders.add(channel, listener)) this.subscribed.set(channel, subscriber.subscribe(channel));
    const off = () => {
      if (!this.riders.remove(channel, listener)) return;
      this.subscribed.delete(channel);
      subscriber.unsubscribe(channel).catch((err: unknown) => this.deps.logger.error({ err }, 'unsubscribe failed'));
    };
    return { off, ready: this.subscribed.get(channel)! };
  }

  async close(): Promise<void> {
    this.closed = true;
    clearTimeout(this.retry);
    await this.client?.end().catch(() => undefined);
    this.deps.subscriber.disconnect();
  }
}
