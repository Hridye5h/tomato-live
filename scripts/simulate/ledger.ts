import { ORDER_STATUSES, type OrderStatus } from '../../src/modules/orders/state-machine.js';

const FINAL: readonly OrderStatus[] = ['DELIVERED', 'CANCELLED'];

/**
 * Judges the server from the outside, using only what its responses promised. It keeps its own record of who
 * holds what, so it does not trust the server's own bookkeeping.
 *
 * An order counts as held from the moment a rider's accept has succeeded until just before the rider reports it
 * delivered. That is slightly less than the real time, so what it reports did happen: no false alarms.
 */
export class Ledger {
  readonly violations: string[] = [];
  private readonly acceptedBy = new Map<string, string>();
  private readonly held = new Map<string, Set<string>>();
  private readonly overloaded = new Set<string>();

  constructor(private readonly capacity: ReadonlyMap<string, number>) {}

  get assignedCount(): number {
    return this.acceptedBy.size;
  }

  riderOf(orderId: string): string | undefined {
    return this.acceptedBy.get(orderId);
  }

  holding(riderId: string): ReadonlySet<string> {
    return new Set(this.held.get(riderId));
  }

  /** The server said yes to this rider's accept. */
  accepted(orderId: string, riderId: string): void {
    const earlier = this.acceptedBy.get(orderId);
    if (earlier === riderId) return; // the rider pressed accept twice
    if (earlier) this.violations.push(`Double assignment: order ${orderId} went to riders ${earlier} and ${riderId}`);
    else this.acceptedBy.set(orderId, riderId);
    const held = this.held.get(riderId) ?? new Set();
    this.held.set(riderId, held.add(orderId));
    this.checkCapacity(riderId, held.size);
  }

  /** Call just before the rider reports the order as delivered. */
  delivering(orderId: string, riderId: string): void {
    this.held.get(riderId)?.delete(orderId);
  }

  /** An open offer holds a slot too. `heldBefore` is what the rider held when the offers were requested. */
  offered(riderId: string, orderIds: readonly string[], heldBefore: ReadonlySet<string>): void {
    const heldThroughout = [...this.holding(riderId)].filter((id) => heldBefore.has(id));
    this.checkCapacity(riderId, new Set([...orderIds, ...heldThroughout]).size);
  }

  lateAccept(orderId: string, riderId: string): void {
    this.violations.push(`Late accept: rider ${riderId} got order ${orderId} after the offer had run out`);
  }

  /** The ids returned for requests that shared one Idempotency-Key. */
  sameKey(ids: readonly string[]): void {
    if (new Set(ids).size > 1) this.violations.push(`Duplicate order: one key created orders ${ids.join(' and ')}`);
  }

  /** Every status one customer saw, in the order they arrived. */
  tracked(orderId: string, statuses: readonly OrderStatus[]): void {
    const wentBack = statuses.some((status, i) => i > 0 && ORDER_STATUSES.indexOf(status) < ORDER_STATUSES.indexOf(statuses[i - 1]!));
    if (wentBack) this.violations.push(`Tracking went backwards: order ${orderId} showed ${statuses.join(', ')}`);
  }

  /** What the server says about the order at the end. */
  finished(orderId: string, status: OrderStatus, riderId: string | null): void {
    if (!FINAL.includes(status)) this.violations.push(`Not delivered: order ${orderId} is still ${status}`);
    const acceptedBy = this.riderOf(orderId) ?? null;
    if (riderId !== acceptedBy) {
      this.violations.push(`Wrong rider: order ${orderId} belongs to ${riderId}, but ${acceptedBy} accepted it`);
    }
  }

  private checkCapacity(riderId: string, load: number): void {
    const capacity = this.capacity.get(riderId) ?? 0;
    if (load <= capacity || this.overloaded.has(riderId)) return; // once per rider is enough
    this.overloaded.add(riderId);
    this.violations.push(`Over capacity: rider ${riderId} has ${load} orders and offers, but room for ${capacity}`);
  }
}
