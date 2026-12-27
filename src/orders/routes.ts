import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { requireRole } from '../auth.js';
import { AppError } from '../errors.js';
import { createOrder, getOrderFor, changeStatus, toOrderJson } from './service.js';
import { STATUSES } from './stateMachine.js';
import { idParam, pointSchema } from '../schemas.js';

// The brief does not fix the request body, so accept the common spellings and normalise them.
function normaliseOrderBody(raw: unknown) {
  if (!raw || typeof raw !== 'object') return raw;
  const b = raw as Record<string, any>;
  const drop = b.delivery ?? b.dropoff ?? b.delivery_location ?? b.deliveryLocation ?? b.location ??
    (b.lat !== undefined && b.lng !== undefined ? { lat: b.lat, lng: b.lng } : undefined);
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    items: Array.isArray(b.items)
      ? b.items.map((i: Record<string, any>) => ({
          name: i.name ?? i.item ?? i.id ?? 'item',
          quantity: i.quantity ?? i.qty ?? 1,
          price: i.price ?? i.unit_price ?? i.unitPrice ?? 0,
        }))
      : [],
    total: b.total ?? b.amount,
    dropoff: drop ? { lat: drop.lat ?? drop.latitude, lng: drop.lng ?? drop.longitude ?? drop.lon } : undefined,
  };
}

const MAX_TOTAL = 10000000;
const itemsSum = (items: { price: number; quantity: number }[]) => items.reduce((s, i) => s + i.price * i.quantity, 0);

const createBody = z.preprocess(
  normaliseOrderBody,
  z
    .object({
      restaurant_id: z.uuid(),
      // Limits keep every value inside the numeric(12,2) total column and text Postgres can store
      // (Postgres rejects NUL characters and half of a UTF-16 surrogate pair).
      items: z
        .array(
          z.object({
            name: z.coerce.string().min(1).max(200).refine((s) => !/\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s), 'Invalid characters in name'),
            quantity: z.coerce.number().int().positive().max(1000),
            price: z.coerce.number().nonnegative().max(100000),
          }),
        )
        .max(100),
      total: z.coerce.number().nonnegative().max(MAX_TOTAL).optional(),
      dropoff: pointSchema.optional(),
    })
    .refine((b) => b.items.length > 0 || b.total !== undefined, { message: 'Provide items or a total' })
    // Without a total the items become the total, so they must fit the same limit.
    .refine((b) => itemsSum(b.items) <= MAX_TOTAL, { message: `items add up to more than ${MAX_TOTAL}`, path: ['items'] })
    // The customer may add a fee on top, but cannot pay less than the items cost.
    .refine((b) => b.total === undefined || b.total + 0.005 >= itemsSum(b.items), {
      message: 'total is less than the sum of the items',
      path: ['total'],
    }),
);

const statusBody = z.preprocess(
  (raw) => {
    const b = (raw ?? {}) as Record<string, any>;
    return { status: typeof (b.status ?? b.to) === 'string' ? String(b.status ?? b.to).toUpperCase() : undefined, reason: b.reason };
  },
  z.object({ status: z.enum(STATUSES), reason: z.string().max(500).optional() }),
);

export async function orderRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/orders', {
    onRequest: requireRole('customer'),
    // The contract is "POST /api/orders (with Idempotency-Key header)". Per the IETF Idempotency-Key draft,
    // a documented-required key that is missing gets a 400 that says so (checked before body validation).
    preValidation: async (req) => {
      if (!req.headers['idempotency-key']) throw new AppError(400, 'IDEMPOTENCY_KEY_MISSING', 'Idempotency-Key header is required');
    },
    schema: {
      tags: ['orders'],
      summary: 'Place an order. The Idempotency-Key header is required; a retry with the same key returns the same order.',
      headers: z.object({ 'idempotency-key': z.string().min(1).max(200) }),
      body: createBody,
    },
  }, async (req, reply) => {
    const { order, replayed } = await createOrder(req.actor!, req.body, req.headers['idempotency-key']);
    reply.header('Idempotent-Replayed', String(replayed));
    return reply.status(replayed ? 200 : 201).send(toOrderJson(order));
  });

  r.get('/api/orders/:id', {
    onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
    schema: { tags: ['orders'], params: idParam },
  }, async (req) => toOrderJson(await getOrderFor(req.actor!, req.params.id)));

  r.post('/api/orders/:id/status', {
    onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
    schema: {
      tags: ['orders'],
      summary: 'Move an order to its next status. Illegal transitions return 409 INVALID_TRANSITION.',
      params: idParam,
      body: statusBody,
    },
  }, async (req) => toOrderJson(await changeStatus(req.actor!, req.params.id, req.body.status, req.body.reason)));
}
