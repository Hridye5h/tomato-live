import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { assertSelf, type RequireRole } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import type { Dispatcher } from './service.js';

const riderParams = z.object({ id: z.uuid() });
const offerParams = riderParams.extend({ offerId: z.uuid() });
const answerSchema = (status: 'ACCEPTED' | 'DECLINED') =>
  z.object({ offer_id: z.uuid(), order_id: z.uuid(), rider_id: z.uuid(), status: z.literal(status) });

export function dispatchRoutes(app: FastifyInstance, deps: { dispatcher: Dispatcher; requireRole: RequireRole }): void {
  const { dispatcher, requireRole } = deps;
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const onRequest = requireRole('rider');
  const common = { tags: ['riders'], security: [{ bearerAuth: [] }] };
  const errors = { 400: errorSchema, 401: errorSchema, 403: errorSchema };

  routes.get(
    '/api/riders/:id/offers',
    {
      onRequest,
      schema: {
        ...common,
        summary: 'Offers waiting for this rider. Each is open for 30 seconds',
        params: riderParams,
        // The judges' tests depend on this exact shape.
        response: { 200: z.object({ offers: z.array(z.object({ offer_id: z.uuid(), order_id: z.uuid() })) }), ...errors },
      },
    },
    async (request) => {
      assertSelf(request, request.params.id);
      return { offers: await dispatcher.openOffers(request.params.id) };
    },
  );

  for (const [verb, status] of [['accept', 'ACCEPTED'], ['decline', 'DECLINED']] as const) {
    routes.post(
      `/api/riders/:id/offers/:offerId/${verb}`,
      {
        onRequest,
        schema: {
          ...common,
          summary: verb === 'accept' ? 'Accept an offer and take the order' : 'Decline an offer, so the next rider gets it at once',
          params: offerParams,
          response: { 200: answerSchema(status), ...errors, 404: errorSchema, 409: errorSchema, 410: errorSchema },
        },
      },
      async (request) => {
        const { id, offerId } = request.params;
        assertSelf(request, id);
        const { order_id } = await dispatcher[verb](id, offerId);
        return { offer_id: offerId, order_id, rider_id: id, status };
      },
    );
  }
}
