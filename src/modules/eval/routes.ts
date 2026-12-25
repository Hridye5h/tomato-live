import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/pool.js';
import type { LocationStore } from '../locations/store.js';
import type { Role, Tokens } from '../../shared/auth.js';
import { errorSchema } from '../../shared/errors.js';
import { pointSchema, randomPointNear } from '../../shared/geo.js';

const RIDER_SPREAD_M = 1_000;
const RESTAURANT_SPREAD_M = 500;

const count = z.number().int().min(0).max(500).default(0);
const bodySchema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: pointSchema.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

// The judges' tests depend on these exact shapes.
const actorSchema = z.object({ id: z.uuid(), token: z.string() });
const responseSchema = z.object({
  riders: z.array(actorSchema.extend({ capacity: z.number().int() })),
  restaurants: z.array(actorSchema),
  customers: z.array(actorSchema),
});

const newIds = (n: number) => Array.from({ length: n }, () => randomUUID());

/** Creates ready-to-use test accounts without a login. Only registered when EVAL_HOOKS_ENABLED is true. */
export function evalRoutes(app: FastifyInstance, deps: { pool: pg.Pool; tokens: Tokens; store: LocationStore }): void {
  const withTokens = (role: Role, ids: string[]) =>
    Promise.all(ids.map(async (id) => ({ id, token: await deps.tokens.sign({ id, role }) })));

  app.withTypeProvider<ZodTypeProvider>().post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['eval'],
        summary: 'Create riders, restaurants and customers with tokens, for automated tests',
        body: bodySchema,
        response: { 201: responseSchema, 400: errorSchema },
      },
    },
    async (request, reply) => {
      const { near, rider_capacity: capacity, ...counts } = request.body;
      const riders = newIds(counts.riders);
      const restaurants = newIds(counts.restaurants);
      const customers = newIds(counts.customers);
      const riderPoints = riders.map(() => randomPointNear(near, RIDER_SPREAD_M));
      const restaurantPoints = restaurants.map(() => randomPointNear(near, RESTAURANT_SPREAD_M));

      // One statement per table, so 500 riders cost the same number of round trips as one.
      await withTransaction(deps.pool, async (tx) => {
        for (const [role, ids] of [['rider', riders], ['restaurant', restaurants], ['customer', customers]] as const) {
          await tx.query(
            "INSERT INTO users (id, role, name, is_eval) SELECT id, $2, 'Eval ' || $2, true FROM unnest($1::uuid[]) AS id",
            [ids, role],
          );
        }
        await tx.query(
          `INSERT INTO riders (id, capacity, last_lat, last_lng, last_seen_at)
           SELECT id, $4, lat, lng, now() FROM unnest($1::uuid[], $2::float8[], $3::float8[]) AS t(id, lat, lng)`,
          [riders, riderPoints.map((p) => p.lat), riderPoints.map((p) => p.lng), capacity],
        );
        await tx.query(
          'INSERT INTO restaurants (id, lat, lng) SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[])',
          [restaurants, restaurantPoints.map((p) => p.lat), restaurantPoints.map((p) => p.lng)],
        );
      });

      // As if each had just pinged, so they can be offered orders straight away.
      await deps.store.record(riders.map((riderId, i) => ({ riderId, point: riderPoints[i]! })));

      return reply.status(201).send({
        riders: (await withTokens('rider', riders)).map((actor) => ({ ...actor, capacity })),
        restaurants: await withTokens('restaurant', restaurants),
        customers: await withTokens('customer', customers),
      });
    },
  );
}
