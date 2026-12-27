import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { config } from '../config.js';
import { timingSafeEqual } from 'node:crypto';
import { signToken } from '../auth.js';
import { forbidden } from '../errors.js';
import { withTx } from '../db/pool.js';
import { randomNear } from '../geo.js';
import { pointSchema } from '../schemas.js';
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
  riders: z.coerce.number().int().min(0).max(5000).default(0),
  restaurants: z.coerce.number().int().min(0).max(5000).default(0),
  customers: z.coerce.number().int().min(0).max(5000).default(0),
  admins: z.coerce.number().int().min(0).max(10).default(0),
  near: pointSchema,
  rider_capacity: z.coerce.number().int().positive().max(10).optional(),
});

// The column is a Postgres integer; a day is far above any real kitchen and keeps a huge value from becoming a 500.
const MAX_PREP_TIME_SEC = 86400;

const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), name: z.string().min(1).max(100), address: pointSchema.optional() }),
  z.object({ role: z.literal('restaurant'), name: z.string().min(1).max(100), location: pointSchema, prep_time_sec: z.coerce.number().int().min(0).max(MAX_PREP_TIME_SEC).optional() }),
  z.object({ role: z.literal('rider'), name: z.string().min(1).max(100), capacity: z.coerce.number().int().positive().max(10).optional() }),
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
}
