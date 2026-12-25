import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../../config.js';
import { currentUser, type RequireRole } from '../../shared/auth.js';
import { AppError, errorSchema } from '../../shared/errors.js';
import { getOrder } from '../orders/service.js';
import { applyPayment, parseEvent, type PaymentEvent, paymentEventSchema } from './service.js';
import { signPayload, verifySignature } from './signature.js';

const WEBHOOK_PATH = '/api/payments/webhook';

type PaymentConfig = Pick<Config, 'PAYMENT_WEBHOOK_SECRET' | 'AUTO_ACCEPT_ON_PAYMENT'>;

const receivedSchema = z.object({
  received: z.literal(true),
  duplicate: z.boolean().describe('This event had already been applied, so nothing changed'),
});

export async function webhookRoutes(app: FastifyInstance, deps: { pool: pg.Pool; config: PaymentConfig }): Promise<void> {
  const { pool, config } = deps;

  // The signature covers the exact bytes sent, so this route needs them untouched.
  // register() keeps this parser away from every other route.
  await app.register((scope, _options, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, parsed) => parsed(null, body));

    scope.post(
      WEBHOOK_PATH,
      {
        // The schema is here for the docs. The body is checked by hand, after its signature.
        validatorCompiler: () => () => true,
        schema: {
          tags: ['payments'],
          summary: 'Payment provider webhook, authenticated by signature',
          headers: z.object({ 'x-signature': z.string().describe('t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>') }),
          body: paymentEventSchema,
          response: { 200: receivedSchema, 400: errorSchema, 401: errorSchema, 404: errorSchema, 422: errorSchema },
        },
      },
      async (request) => {
        const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const header = request.headers['x-signature'];
        verifySignature(Array.isArray(header) ? undefined : header, rawBody, config.PAYMENT_WEBHOOK_SECRET);

        const event = parseEvent(rawBody);
        // Unknown event types get a success, or the provider would keep retrying them.
        if (!event) return { received: true, duplicate: false };

        const applied = await applyPayment(pool, event, { autoAccept: config.AUTO_ACCEPT_ON_PAYMENT });
        request.log.info({ event_id: event.id, order_id: event.data.order_id, applied }, 'payment event');
        return { received: true, duplicate: !applied };
      },
    );
    done();
  });
}

/** Plays the payment provider: builds an event, signs it, and calls our webhook the way a real one would. */
export function mockProviderRoutes(
  app: FastifyInstance,
  deps: { pool: pg.Pool; config: PaymentConfig; requireRole: RequireRole },
): void {
  app.withTypeProvider<ZodTypeProvider>().post(
    '/api/payments/mock/:orderId/pay',
    {
      onRequest: deps.requireRole('customer'),
      schema: {
        tags: ['payments'],
        security: [{ bearerAuth: [] }],
        summary: 'Pay for an order through the mock provider',
        params: z.object({ orderId: z.uuid() }),
        response: {
          200: z.object({ event_id: z.string(), payment_status: z.string() }),
          400: errorSchema, 401: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 502: errorSchema,
        },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const order = await getOrder(deps.pool, user, request.params.orderId);
      if (order.payment_status !== 'PENDING' || order.status === 'CANCELLED') {
        throw new AppError(409, 'NOT_PAYABLE', 'This order is already paid or cancelled');
      }

      const event: PaymentEvent = {
        id: `evt_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      };
      const payload = Buffer.from(JSON.stringify(event));
      // inject() runs the real webhook route, signature check included, without a network hop.
      const response = await app.inject({
        method: 'POST',
        url: WEBHOOK_PATH,
        headers: { 'content-type': 'application/json', 'x-signature': signPayload(deps.config.PAYMENT_WEBHOOK_SECRET, payload) },
        payload,
      });
      if (response.statusCode !== 200) throw new AppError(502, 'WEBHOOK_FAILED', 'The webhook did not accept the payment');
      const { payment_status } = await getOrder(deps.pool, user, order.id);
      return { event_id: event.id, payment_status };
    },
  );
}
