import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { type AuthUser, currentUser, type RequireRole } from '../../shared/auth.js';
import { AppError, errorSchema } from '../../shared/errors.js';
import type { RateLimiter } from '../../shared/rate-limit.js';
import type { LocationStore } from '../locations/store.js';
import { getOrder } from '../orders/service.js';
import { ORDER_STATUSES } from '../orders/state-machine.js';
import { etaSeconds } from '../tracking/eta.js';
import { askAgent, type SupportAgent } from './agent.js';
import { templateAnswer } from './answer.js';
import { classifyDelay, DELAY_REASONS, type DelayReason } from './delays.js';
import { loadFacts } from './facts.js';

const DELAY_REPORT_LIMIT = 2_000;

const reasonSchema = z.enum(Object.keys(DELAY_REASONS) as [DelayReason, ...DelayReason[]]);
const status = z.enum(ORDER_STATUSES);
const minutes = z.number().int();

const askSchema = z.object({
  order_id: z.uuid().optional().describe("Defaults to the customer's latest order"),
  question: z.string().trim().min(1).max(1_000),
});
const answerSchema = z.object({
  order_id: z.uuid(),
  answer: z.string(),
  status,
  eta_seconds: z.number().nullable(),
  is_late: z.boolean(),
  late_by_minutes: minutes,
  delay_reason: reasonSchema,
  source: z.enum(['ai', 'template']).describe('Who wrote `answer`. Every other field always comes from the database'),
});
const reportSchema = z.object({
  late_orders: minutes,
  by_reason: z.partialRecord(reasonSchema, minutes),
  orders: z.array(z.object({ order_id: z.uuid(), status, reason: reasonSchema, late_by_minutes: minutes })),
});

export interface SupportDeps {
  pool: pg.Pool;
  store: LocationStore;
  requireRole: RequireRole;
  limiter: RateLimiter;
  /** Null without an API key. Support then answers from templates. */
  agent: SupportAgent | null;
}

export function supportRoutes(app: FastifyInstance, { pool, store, requireRole, limiter, agent }: SupportDeps): void {
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const common = { tags: ['support'], security: [{ bearerAuth: [] }] };

  routes.post(
    '/api/support/ask',
    {
      onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
      schema: {
        ...common,
        summary: 'Ask about an order, for example "Where is my order?" or "Why is it late?"',
        body: askSchema,
        response: { 200: answerSchema, 400: errorSchema, 401: errorSchema, 403: errorSchema, 404: errorSchema },
      },
    },
    async (request) => {
      const user = currentUser(request);
      const id = request.body.order_id ?? (await latestOrderId(pool, user));
      await getOrder(pool, user, id); // refuses anyone who may not see this order
      const [facts] = await loadFacts(pool, store, [id]);
      const delay = classifyDelay(facts!);
      const useAgent = agent !== null && (await limiter.take('ai', user.id)) === 0;
      const written = useAgent ? await askAgent(agent, facts!, delay, request.body.question, request.log) : null;
      return {
        order_id: id,
        answer: written ?? templateAnswer(facts!, delay),
        status: facts!.order.status,
        eta_seconds: etaSeconds(facts!.order, facts!.rider),
        is_late: delay.late,
        late_by_minutes: delay.late_by_minutes,
        delay_reason: delay.reason,
        source: written === null ? ('template' as const) : ('ai' as const),
      };
    },
  );

  routes.get(
    '/api/ops/delays',
    {
      onRequest: requireRole('admin'),
      schema: {
        ...common,
        summary: 'Late orders of the last 24 hours, delivered or not, counted by reason',
        response: { 200: reportSchema, 401: errorSchema, 403: errorSchema },
      },
    },
    async () => {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM orders WHERE placed_at > now() - interval '24 hours' AND status <> 'CANCELLED' ORDER BY placed_at DESC LIMIT $1",
        [DELAY_REPORT_LIMIT],
      );
      const facts = await loadFacts(pool, store, rows.map((row) => row.id));
      const orders = facts
        .map((f) => ({ order_id: f.order.id, status: f.order.status, ...classifyDelay(f) }))
        .filter((order) => order.late)
        .sort((a, b) => b.late_by_minutes - a.late_by_minutes);
      const byReason: Partial<Record<DelayReason, number>> = {};
      for (const { reason } of orders) byReason[reason] = (byReason[reason] ?? 0) + 1;
      return { late_orders: orders.length, by_reason: byReason, orders };
    },
  );
}

async function latestOrderId(pool: pg.Pool, user: AuthUser): Promise<string> {
  if (user.role !== 'customer') throw new AppError(400, 'ORDER_ID_REQUIRED', 'Send the order_id you are asking about');
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM orders WHERE customer_id = $1 ORDER BY placed_at DESC LIMIT 1', [user.id]);
  if (!rows[0]) throw new AppError(404, 'ORDER_NOT_FOUND', 'You have no orders yet');
  return rows[0].id;
}
