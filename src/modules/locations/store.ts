import type { ChainableCommander, Redis } from 'ioredis';
import type { Point } from '../../shared/geo.js';

/** A rider who has been silent this long is offline. */
export const OFFLINE_AFTER_MS = 60_000;

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:seen'; // score = time of the last ping, in ms
const POSITION_TTL_S = 120;
const positionKey = (riderId: string) => `rider:${riderId}:loc`;
export const riderChannel = (riderId: string) => `ch:rider:${riderId}`;

// Runs as one step inside Redis. As separate commands, a rider who pinged between
// "find silent riders" and "remove them" would be removed while online.
const REMOVE_SILENT = `
  local silent = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
  for _, id in ipairs(silent) do
    redis.call('ZREM', KEYS[1], id)
    redis.call('ZREM', KEYS[2], id)
  end
  return #silent`;

export interface Ping {
  riderId: string;
  point: Point;
}
export interface Position extends Point {
  at: number;
}

async function run(commands: ChainableCommander): Promise<unknown[]> {
  const results = (await commands.exec()) ?? [];
  // exec() resolves even when a command fails, so failures have to be looked for.
  return results.map(([error, value]) => {
    if (error) throw error;
    return value;
  });
}

/** Live rider positions. Redis only: a ping never touches Postgres. */
export class LocationStore {
  constructor(private readonly redis: Redis) {}

  /** Saves positions and brings the riders online. Any number of pings is one round trip. */
  async record(pings: Ping[], now = Date.now()): Promise<void> {
    if (pings.length === 0) return;
    // A transaction, because a sweep that ran between these commands would see the old last-seen time
    // and delete the position that was just written.
    const transaction = this.redis.multi();
    for (const { riderId, point } of pings) {
      const position = JSON.stringify({ ...point, at: now } satisfies Position);
      transaction.geoadd(GEO_KEY, point.lng, point.lat, riderId);
      transaction.zadd(SEEN_KEY, now, riderId);
      transaction.set(positionKey(riderId), position, 'EX', POSITION_TTL_S);
      transaction.publish(riderChannel(riderId), position);
    }
    await run(transaction);
  }

  /** Online riders within the radius, nearest first. */
  async nearest(center: Point, radiusM: number, limit: number, now = Date.now()): Promise<{ riderId: string; distanceM: number }[]> {
    // Removing silent riders first means they can neither be returned nor use up the limit.
    await this.removeSilent(now);
    const found = (await this.redis.geosearch(
      GEO_KEY, 'FROMLONLAT', center.lng, center.lat, 'BYRADIUS', radiusM, 'm', 'ASC', 'COUNT', limit, 'WITHDIST',
    )) as [string, string][];
    return found.map(([riderId, distance]) => ({ riderId, distanceM: Number(distance) }));
  }

  /** The rider's last position, kept for two minutes. */
  async position(riderId: string): Promise<Position | null> {
    return (await this.positions([riderId])).get(riderId) ?? null;
  }

  /** Last positions of the riders who have one. */
  async positions(riderIds: string[]): Promise<Map<string, Position>> {
    if (riderIds.length === 0) return new Map();
    const values = await this.redis.mget(riderIds.map(positionKey));
    return new Map(riderIds.flatMap((id, i) => (values[i] ? [[id, JSON.parse(values[i]) as Position] as const] : [])));
  }

  /** Takes silent riders offline. Returns how many there were. */
  async removeSilent(now = Date.now()): Promise<number> {
    return (await this.redis.eval(REMOVE_SILENT, 2, SEEN_KEY, GEO_KEY, now - OFFLINE_AFTER_MS)) as number;
  }

  /** Latest position of every rider who has pinged at or after `since`. */
  async changedSince(since: number): Promise<(Position & { riderId: string })[]> {
    const ids = await this.redis.zrangebyscore(SEEN_KEY, since, '+inf');
    return [...(await this.positions(ids))].map(([riderId, position]) => ({ riderId, ...position }));
  }
}
