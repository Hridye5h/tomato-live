import { Redis } from 'ioredis';

/** `blocking` is for queue workers and subscribers, whose commands must wait for a lost connection to return. */
export function createRedis(url: string, onError: (error: Error) => void, options: { blocking?: boolean } = {}): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: options.blocking ? null : 1 });
  // Without a listener, a dropped connection would crash the process instead of reconnecting.
  redis.on('error', onError);
  return redis;
}
