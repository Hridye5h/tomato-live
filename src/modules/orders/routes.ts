import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { currentUser, type RequireRole } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import { normalizeOrderBody } from './normalize.js';
import { createOrderHeaders, createOrderSchema, orderParams, orderSchema, statusSchema } from './schemas.js';
import { changeStatus, createOrder, getOrder } from './service.js';

export function orderRoutes(app: FastifyInstance, deps: { pool: pg.Pool; requireRole: RequireRole; onReady: (orderId: string) => void }): void {
  const { pool, requireRole, onReady } = deps;
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const anyRole = requireRole('customer', 'restaurant', 'rider', 'admin');
  const common = { tags: ['orders'], security: [{ bearerAuth: [] }] };
  const errors = { 400: errorSchema, 401: errorSchema, 403: errorSchema, 404: errorSchema };

  routes.post(
    '/api/orders',
    {
      onRequest: requireRole('customer'),
      preValidation: (request, _reply, done) => {
        request.body = normalizeOrderBody(request.body) as typeof request.body;
        done();
      },
      schema: {
        ...common,
        summary: 'Place an order. Repeating a request with the same Idempotency-Key returns the same order',
        headers: createOrderHeaders,
        body: createOrderSchema,
        response: { 201: orderSchema, ...errors, 422: errorSchema },
      },
    },
    async (request, reply) => {
      const key = request.headers['idempotency-key'];
      const { order, replayed } = await createOrder(pool, currentUser(request), key, request.body);
      if (replayed) reply.header('Idempotent-Replayed', 'true');
      return reply.status(201).send(order);
    },
  );

  routes.get(
    '/api/orders/:id',
    { onRequest: anyRole, schema: { ...common, summary: 'Read an order', params: orderParams, response: { 200: orderSchema, ...errors } } },
    (request) => getOrder(pool, currentUser(request), request.params.id),
  );

  routes.post(
    '/api/orders/:id/status',
    {
      onRequest: anyRole,
      schema: {
        ...common,
        summary: 'Move an order to its next status',
        params: orderParams,
        body: statusSchema,
        response: { 200: orderSchema, ...errors, 409: errorSchema },
      },
    },
    async (request) => {
      const order = await changeStatus(pool, currentUser(request), request.params.id, request.body.status);
      if (order.status === 'READY') onReady(order.id);
      return order;
    },
  );
}
