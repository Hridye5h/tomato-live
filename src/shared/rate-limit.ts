import type { FastifyBaseLogger, FastifyReply } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from './errors.js';

/**
 * Each account has one bucket per rule. A request takes a token, and tokens refill at a steady rate, so short bursts
 * are fine and constant hammering is not. The numbers are far above what a person, or the simulator, ever sends.
 */
const RULES = {
  read: { burst: 2_000, perSecond: 500 },
  write: { burst: 600, perSecond: 20 },
  /** Per email, to slow down password guessing. */
  login: { burst: 30, perSecond: 1 },
  /** Questions sent to the paid AI model. Past this, support answers from templates instead of refusing. */
  ai: { burst: 20, perSecond: 0.2 },
} as const;
export type RateRule = keyof typeof RULES;

const REDIS_TIMEOUT_MS = 1_000;

// Runs as one step inside Redis, so simultaneous requests cannot spend the same token, even through different servers.
// It uses Redis's clock, because the servers' clocks may differ. Returns 0, or the seconds until a token is free.
const TAKE_TOKEN = `
  local burst, per_second = tonumber(ARGV[1]), tonumber(ARGV[2])
  local time = redis.call('TIME')
  local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'at')
  local tokens, at = tonumber(bucket[1]) or burst, tonumber(bucket[2]) or now
  tokens = math.min(burst, tokens + math.max(0, now - at) * per_second / 1000)
  if tokens < 1 then return math.max(1, math.ceil((1 - tokens) / per_second)) end
  redis.call('HSET', KEYS[1], 'tokens', tokens - 1, 'at', now)
  redis.call('PEXPIRE', KEYS[1], math.ceil(burst / per_second * 1000))
  return 0`;

export class RateLimiter {
  constructor(
    private readonly redis: Redis,
    private readonly logger: FastifyBaseLogger,
    private readonly enabled = true,
  ) {}

  /** Uses up one request. Returns 0 if it is allowed, otherwise how many seconds to wait. */
  async take(rule: RateRule, subject: string): Promise<number> {
    // Limits protect the service, so they must not take it down: without Redis, everything is allowed.
    // Checking the status first matters, because a command sent while disconnected waits for the reconnect.
    if (!this.enabled || this.redis.status !== 'ready') return 0;
    const { burst, perSecond } = RULES[rule];
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // setImmediate, because a busy server can be late to read answers that have already arrived. They must count first,
      // or a big enough burst would let itself through.
      timer = setTimeout(() => setImmediate(() => reject(new Error('Redis took too long'))), REDIS_TIMEOUT_MS);
    });
    try {
      return (await Promise.race([this.redis.eval(TAKE_TOKEN, 1, `limit:${rule}:${subject}`, burst, perSecond), timeout])) as number;
    } catch (err) {
      this.logger.warn({ err, rule }, 'rate limit check failed, allowing the request');
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Refuses the request with 429 if the limit is used up. */
  async enforce(rule: RateRule, subject: string, reply: FastifyReply): Promise<void> {
    const seconds = await this.take(rule, subject);
    if (seconds === 0) return;
    reply.header('retry-after', seconds);
    throw new AppError(429, 'RATE_LIMITED', `Too many requests, try again in ${seconds} s`, { retry_after_seconds: seconds });
  }
}
