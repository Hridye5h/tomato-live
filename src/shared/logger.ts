import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import { pino } from 'pino';
import type { Config } from '../config.js';

/** Live tracking accepts a token in the URL. Whoever reads the logs must not be able to use it. */
export const hideToken = (url: string) => url.replace(/([?&]token=)[^&]*/gi, '$1[hidden]');

/** Created before anything else, so connection errors during startup can be logged. */
export function createLogger(config: Config): FastifyBaseLogger {
  return pino({
    level: config.LOG_LEVEL,
    serializers: {
      req: (request: FastifyRequest) => ({ method: request.method, url: hideToken(request.url), ip: request.ip }),
    },
    ...(config.NODE_ENV === 'development' && { transport: { target: 'pino-pretty' } }),
  });
}
