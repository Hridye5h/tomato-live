import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { currentUser, type RequireRole } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import { orderParams } from '../orders/schemas.js';
import { getOrder } from '../orders/service.js';
import { OrderStream, type StreamDeps } from './stream.js';

const DESCRIPTION = `Events are \`snapshot\` (on connect and every 15 seconds), \`status\` and \`location\`. Each carries the full state:

\`{"order_id", "status", "rider_id", "location": {"lat", "lng", "updated_at"} | null, "eta_seconds", "eta_at"}\`

The stream ends after \`DELIVERED\` or \`CANCELLED\`. Browsers' EventSource cannot send headers, so it may pass \`?token=\` instead.`;

export function trackingRoutes(app: FastifyInstance, deps: StreamDeps & { requireRole: RequireRole }): void {
  const streams = new Set<OrderStream>();
  // Closing the server waits for open responses, and these would never finish by themselves.
  app.addHook('preClose', (done) => {
    for (const stream of streams) stream.end();
    done();
  });

  app.withTypeProvider<ZodTypeProvider>().get(
    '/api/orders/:id/track',
    {
      exposeHeadRoute: false, // a HEAD request would open a stream that nobody reads
      onRequest: [
        (request, _reply, done) => {
          const { token } = request.query as { token?: unknown };
          if (typeof token === 'string') request.headers.authorization ??= `Bearer ${token}`;
          done();
        },
        deps.requireRole('customer', 'restaurant', 'rider', 'admin'),
      ],
      schema: {
        tags: ['orders'],
        security: [{ bearerAuth: [] }],
        summary: 'Follow an order live, as server-sent events',
        description: DESCRIPTION,
        params: orderParams,
        querystring: z.object({ token: z.string().optional() }),
        response: { 401: errorSchema, 403: errorSchema, 404: errorSchema },
      },
    },
    async (request, reply) => {
      const order = await getOrder(deps.pool, currentUser(request), request.params.id);
      const stream = new OrderStream(deps, order);
      streams.add(stream);
      stream.output.on('close', () => streams.delete(stream));
      return reply
        .type('text/event-stream')
        .header('cache-control', 'no-cache, no-transform')
        .header('x-accel-buffering', 'no') // tells proxies to pass events on at once
        .send(stream.output as never);
    },
  );
}
