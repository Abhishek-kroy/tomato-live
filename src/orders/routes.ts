import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { requireRole } from '../auth.js';
import { AppError } from '../errors.js';
import { createOrder, getOrderFor, changeStatus, toOrderJson } from './service.js';
import { STATUSES } from './stateMachine.js';
import { idParam, int, money, pointSchema, text } from '../schemas.js';

// The brief does not fix the request body, so accept the common spellings and normalise them.
function normaliseOrderBody(raw: unknown) {
  if (!raw || typeof raw !== 'object') return raw;
  const b = raw as Record<string, any>;
  const drop = b.delivery ?? b.dropoff ?? b.delivery_location ?? b.deliveryLocation ?? b.location ??
    (b.lat !== undefined && b.lng !== undefined ? { lat: b.lat, lng: b.lng } : undefined);
  return {
    restaurant_id: b.restaurant_id ?? b.restaurantId,
    // Anything but a list (or no items at all) is left as it is, so the schema rejects it.
    items: Array.isArray(b.items)
      ? b.items.map((i: unknown) => {
          if (!i || typeof i !== 'object') return i;
          const it = i as Record<string, any>;
          return { name: it.name ?? it.item ?? it.id ?? 'item', quantity: it.quantity ?? it.qty ?? 1, price: it.price ?? it.unit_price ?? it.unitPrice ?? 0 };
        })
      : b.items,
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
      // Limits keep every value inside the numeric(12,2) total column (see src/schemas.ts for the input policy).
      items: z
        .array(
          z.object({
            name: z.preprocess((v) => (typeof v === 'number' ? String(v) : v), text(200)),
            quantity: int(1, 1000),
            price: money(0, 100000),
          }),
        )
        .max(100)
        .default([]), // optional: an order may give only a total
      total: money(0, MAX_TOTAL).optional(),
      dropoff: pointSchema.optional(),
    })
    .refine((b) => b.items.length > 0 || b.total !== undefined, { message: 'Provide items or a total' })
    // A free order would skip payment entirely; nothing on the platform costs nothing.
    .refine((b) => (b.total ?? itemsSum(b.items)) > 0, { message: 'The order total must be more than 0', path: ['total'] })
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
  z.object({ status: z.enum(STATUSES), reason: text(500, { multiline: true }).optional() }),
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
      // Printable ASCII only (the IETF Idempotency-Key draft makes the key a structured-field string).
      headers: z.object({ 'idempotency-key': z.string().min(1).max(200).regex(/^[\x20-\x7e]+$/, 'Printable ASCII only') }),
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
      summary: 'Move an order to its next status (status is case-insensitive). Illegal transitions return 409 INVALID_TRANSITION; a role that may not make the move gets 403.',
      params: idParam,
      body: statusBody,
    },
  }, async (req) => toOrderJson(await changeStatus(req.actor!, req.params.id, req.body.status, req.body.reason)));
}
