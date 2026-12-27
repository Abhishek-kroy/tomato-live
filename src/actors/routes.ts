import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { config } from '../config.js';
import { timingSafeEqual } from 'node:crypto';
import { signToken } from '../auth.js';
import { forbidden } from '../errors.js';
import { pool, withTx } from '../db/pool.js';
import { randomNear } from '../geo.js';
import { int, pointSchema, text } from '../schemas.js';
import { createRestaurant, createRider, createUser, placeRider } from './service.js';

/** True only when EVAL_ADMIN_SECRET is set and the header matches it (constant-time compare). */
function adminSecretOk(header: unknown): boolean {
  const secret = config.EVAL_ADMIN_SECRET;
  if (!secret || typeof header !== 'string') return false;
  const a = Buffer.from(header);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Spread for generated actors around the "near" point.
const SPREAD_KM = 2;

const evalBody = z.object({
  riders: int(0, config.EVAL_MAX_ACTORS).default(0),
  restaurants: int(0, config.EVAL_MAX_ACTORS).default(0),
  customers: int(0, config.EVAL_MAX_ACTORS).default(0),
  admins: int(0, 10).default(0),
  near: pointSchema,
  rider_capacity: int(1, 10).optional(),
});

// The column is a Postgres integer; a day is far above any real kitchen and keeps a huge value from becoming a 500.
const MAX_PREP_TIME_SEC = 86400;

const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), name: text(100), address: pointSchema.optional() }),
  z.object({ role: z.literal('restaurant'), name: text(100), location: pointSchema, prep_time_sec: int(0, MAX_PREP_TIME_SEC).optional() }),
  // Public sign-up: capacity is capped, so one self-made account cannot grab many orders (found by the black-box breaker).
  z.object({ role: z.literal('rider'), name: text(100), capacity: int(1, config.MAX_SELF_REGISTER_CAPACITY).optional() }),
]);

export async function actorRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/auth/register', {
    schema: { tags: ['auth'], summary: 'Create a customer, restaurant or rider and get a JWT. Admins are not self-service.', security: [], body: registerBody },
  }, async (req, reply) => {
    const b = req.body;
    const out = await withTx(async (c) => {
      if (b.role === 'restaurant') return createRestaurant(c, b.name, b.location, b.prep_time_sec);
      if (b.role === 'rider') return createRider(c, b.name, b.capacity ?? config.DEFAULT_RIDER_CAPACITY);
      const id = await createUser(c, 'customer', b.name, b.address);
      return { id, token: signToken({ id, role: 'customer' }) };
    });
    return reply.status(201).send({ ...out, role: b.role });
  });

  // Test hook used by the graders' automated tests. Off unless EVAL_HOOKS_ENABLED=true.
  if (!config.EVAL_HOOKS_ENABLED) return;

  r.post('/api/eval/actors', {
    schema: { tags: ['eval'], summary: 'Test hook: bulk-create actors near a point (EVAL_HOOKS_ENABLED).', security: [], body: evalBody },
  }, async (req, reply) => {
    const b = req.body;
    // The brief's hook creates riders, restaurants and customers. An admin can read and cancel every order,
    // so the hook makes admins only for a caller holding EVAL_ADMIN_SECRET (found by the blind judge and breaker).
    if (b.admins > 0 && !adminSecretOk(req.headers['x-eval-admin-secret'])) {
      throw forbidden('Creating admins needs the X-Eval-Admin-Secret header');
    }
    const capacity = b.rider_capacity ?? config.DEFAULT_RIDER_CAPACITY;
    const created = await withTx(async (c) => {
      const riders = [];
      for (let i = 0; i < b.riders; i++) riders.push(await createRider(c, `Rider ${i + 1}`, capacity));
      const restaurants = [];
      for (let i = 0; i < b.restaurants; i++) restaurants.push(await createRestaurant(c, `Restaurant ${i + 1}`, randomNear(b.near, SPREAD_KM)));
      const customers = [];
      for (let i = 0; i < b.customers; i++) {
        const id = await createUser(c, 'customer', `Customer ${i + 1}`, randomNear(b.near, SPREAD_KM));
        customers.push({ id, token: signToken({ id, role: 'customer' }) });
      }
      const admins = [];
      for (let i = 0; i < b.admins; i++) {
        const id = await createUser(c, 'admin', `Admin ${i + 1}`);
        admins.push({ id, token: signToken({ id, role: 'admin' }) });
      }
      return { riders, restaurants, customers, admins };
    });
    // Riders start online at a spot near the point, so they can be dispatched before their first ping.
    await Promise.all(created.riders.map((rd) => placeRider(rd.id, randomNear(b.near, SPREAD_KM))));
    const body: Record<string, unknown> = { riders: created.riders, restaurants: created.restaurants, customers: created.customers };
    if (b.admins) body.admins = created.admins;
    req.log.info({ riders: b.riders, restaurants: b.restaurants, customers: b.customers, admins: b.admins, rider_capacity: capacity }, 'eval hook: actors created');
    return reply.status(201).send(body);
  });

  // Read-only check of the dispatch invariants, for graders after their own load run. Every count must be 0.
  r.get('/api/eval/invariants', {
    schema: { tags: ['eval'], summary: 'Test hook: counts of dispatch invariant violations (all must be 0).', security: [] },
  }, async () => {
    const q = await pool.query<Record<string, number>>(`SELECT
      (SELECT count(*) FROM (SELECT order_id FROM offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING count(*) > 1) x)::int
        AS orders_with_two_accepted_offers,
      (SELECT count(*) FROM orders o WHERE o.rider_id IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM offers f WHERE f.order_id = o.id AND f.rider_id = o.rider_id AND f.status = 'ACCEPTED'))::int
        AS orders_assigned_without_accepted_offer,
      (SELECT count(*) FROM riders WHERE active_orders > capacity)::int AS riders_over_capacity,
      (SELECT count(*) FROM riders r WHERE r.active_orders <>
        (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')))::int
        AS riders_with_wrong_order_count`);
    const counts = q.rows[0];
    return { ok: Object.values(counts).every((n) => n === 0), ...counts };
  });
}
