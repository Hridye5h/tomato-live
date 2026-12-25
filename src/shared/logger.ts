import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import type { Config } from '../config.js';

/** Created before anything else, so connection errors during startup can be logged. */
export function createLogger(config: Config): FastifyBaseLogger {
  return pino({
    level: config.LOG_LEVEL,
    ...(config.NODE_ENV === 'development' && { transport: { target: 'pino-pretty' } }),
  });
}
