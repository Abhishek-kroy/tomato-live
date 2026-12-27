import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { routes } from '../src/routes.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/redis.js';
import { sign } from '../src/payments/signature.js';

export const NEAR = { lat: 12.9716, lng: 77.5946 }; // Bengaluru

export async function setup(): Promise<FastifyInstance> {
  await migrate();
  await pool.query(`TRUNCATE outbox, payment_events, offers, idempotency_keys, order_events, orders, riders, restaurants, users CASCADE`);
  await redis.flushdb();
  const app = await buildApp(routes);
  await app.ready();
  return app;
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

export type Actors = {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
  admins?: Array<{ id: string; token: string }>;
};

export async function makeActors(app: FastifyInstance, n: Partial<Record<'riders' | 'restaurants' | 'customers' | 'admins', number>>, capacity = 2): Promise<Actors> {
  const res = await app.inject({ method: 'POST', url: '/api/eval/actors', headers: { 'x-eval-admin-secret': process.env.EVAL_ADMIN_SECRET ?? '' }, payload: { riders: 0, restaurants: 0, customers: 0, ...n, near: NEAR, rider_capacity: capacity } });
  if (res.statusCode !== 201) throw new Error(res.body);
  return res.json();
}

export async function placeOrder(app: FastifyInstance, a: Actors, opts: { key?: string; customer?: number; restaurant?: number } = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...auth(a.customers[opts.customer ?? 0].token), 'idempotency-key': opts.key ?? randomUUID() },
    payload: { restaurant_id: a.restaurants[opts.restaurant ?? 0].id, items: [{ name: 'Masala dosa', quantity: 2, price: 120 }] },
  });
  return res;
}

export function signedWebhook(body: object, opts: { secret?: string; t?: number } = {}) {
  const raw = JSON.stringify(body);
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const v1 = sign(opts.secret ?? 'whsec_aiopen_r2_test', t, raw);
  return { payload: raw, headers: { 'content-type': 'application/json', 'x-signature': `t=${t},v1=${v1}` } };
}

export async function pay(app: FastifyInstance, orderId: string, amount = 240, eventId = `evt_${orderId}`) {
  const w = signedWebhook({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return app.inject({ method: 'POST', url: '/api/payments/webhook', ...w });
}

export async function setStatus(app: FastifyInstance, token: string, orderId: string, status: string) {
  return app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: auth(token), payload: { status } });
}

export async function teardown(app: FastifyInstance) {
  await app.close();
}
