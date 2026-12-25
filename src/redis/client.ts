import { Redis } from 'ioredis';

export function createRedis(url: string, onError: (error: Error) => void): Redis {
  const redis = new Redis(url, { maxRetriesPerRequest: 1 });
  // Without a listener, a dropped connection would crash the process instead of reconnecting.
  redis.on('error', onError);
  return redis;
}
