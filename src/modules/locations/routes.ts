import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertSelf, type RequireRole } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import { pointSchema, toPoint } from '../../shared/geo.js';
import type { LocationStore } from './store.js';

export function locationRoutes(app: FastifyInstance, deps: { store: LocationStore; requireRole: RequireRole }): void {
  app.withTypeProvider<ZodTypeProvider>().post(
    '/api/riders/:id/location',
    {
      onRequest: deps.requireRole('rider'),
      preValidation: (request, _reply, done) => {
        request.body = (toPoint(request.body) ?? request.body) as typeof request.body;
        done();
      },
      schema: {
        tags: ['riders'],
        security: [{ bearerAuth: [] }],
        summary: 'Report a position, every 5 seconds. A rider silent for 60 seconds goes offline',
        params: z.object({ id: z.uuid() }),
        body: pointSchema,
        response: { 202: z.object({ accepted: z.literal(true) }), 400: errorSchema, 401: errorSchema, 403: errorSchema },
      },
    },
    async (request, reply) => {
      assertSelf(request, request.params.id);
      await deps.store.record([{ riderId: request.params.id, point: request.body }]);
      return reply.status(202).send({ accepted: true });
    },
  );
}
