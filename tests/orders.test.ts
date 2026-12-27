import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { pool } from '../src/db/pool.js';
import { reapIdempotencyKeys } from '../src/orders/service.js';
import { STATUSES, TRANSITIONS } from '../src/orders/stateMachine.js';
import { auth, makeActors, pay, placeOrder, setStatus, setup, signedWebhook, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
let a: Actors;

beforeAll(async () => {
  app = await setup();
  a = await makeActors(app, { riders: 2, restaurants: 2, customers: 2, admins: 1 });
});
afterAll(() => teardown(app));

describe('auth and errors (M1)', () => {
  it('rejects a missing token with the shared error format', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/orders/00000000-0000-0000-0000-000000000000' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: expect.any(String) } });
  });

  it('rejects the wrong role', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.riders[0].token), payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('requires the Idempotency-Key header (400 with its own code)', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.customers[0].token), payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'x', quantity: 1, price: 1 }] } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_MISSING');
  });

  it('validates input', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(a.customers[0].token), 'idempotency-key': 'k-validate' }, payload: { restaurant_id: 'nope', items: [] } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it("hides other customers' orders", async () => {
    const order = (await placeOrder(app, a)).json();
    const res = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[1].token) });
    expect(res.statusCode).toBe(404);
  });
});

describe('idempotent creation (M2)', () => {
  it('returns the same order for the same key', async () => {
    const first = await placeOrder(app, a, { key: 'k-1' });
    const second = await placeOrder(app, a, { key: 'k-1' });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).toBe(first.json().id);
    expect(first.json()).toMatchObject({ status: 'PLACED', total: 240 });
  });

  it('creates exactly one order under concurrent retries', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => placeOrder(app, a, { key: 'k-race' })));
    const ids = new Set(results.map((r) => r.json().id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
  });

  it('rejects the same key with a different body', async () => {
    await placeOrder(app, a, { key: 'k-2', restaurant: 0 });
    const res = await placeOrder(app, a, { key: 'k-2', restaurant: 1 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});

describe('state machine (M2) and payment gate (M6)', () => {
  it('refuses acceptance before payment, then follows the legal path', async () => {
    const order = (await placeOrder(app, a)).json();
    const rest = a.restaurants[0].token;

    const early = await setStatus(app, rest, order.id, 'ACCEPTED');
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('PAYMENT_REQUIRED');

    expect((await pay(app, order.id)).statusCode).toBe(200);
    expect((await setStatus(app, rest, order.id, 'ACCEPTED')).json().status).toBe('ACCEPTED');
  });

  it('rejects illegal transitions', async () => {
    const order = (await placeOrder(app, a)).json();
    const res = await setStatus(app, a.admins![0].token, order.id, 'DELIVERED');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: 'INVALID_TRANSITION', details: { from: 'PLACED', to: 'DELIVERED' } });
  });

  it('lets only one of two racing transitions win', async () => {
    const order = (await placeOrder(app, a)).json();
    await pay(app, order.id);
    const [x, y] = await Promise.all([
      setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED'),
      setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED'),
    ]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([200, 409]);
  });

  it('enforces cancellation rules', async () => {
    const order = (await placeOrder(app, a)).json();
    await pay(app, order.id);
    await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
    // The customer can no longer cancel once the restaurant has accepted.
    const res = await setStatus(app, a.customers[0].token, order.id, 'CANCELLED');
    expect(res.statusCode).toBe(403);
    expect((await setStatus(app, a.admins![0].token, order.id, 'CANCELLED')).json().status).toBe('CANCELLED');
  });

  it('answers 403 when the role may never set that status, whatever the current one', async () => {
    const order = (await placeOrder(app, a)).json();
    const res = await setStatus(app, a.customers[0].token, order.id, 'READY');
    expect(res.statusCode).toBe(403);
  });

  it('lets the customer or restaurant cancel a READY order only while no rider is assigned', async () => {
    const ready = async () => {
      const order = (await placeOrder(app, a)).json();
      await pay(app, order.id);
      await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
      await setStatus(app, a.restaurants[0].token, order.id, 'READY');
      return order.id as string;
    };
    const free = await ready();
    expect((await setStatus(app, a.customers[0].token, free, 'CANCELLED')).json().status).toBe('CANCELLED');
    const free2 = await ready();
    expect((await setStatus(app, a.restaurants[0].token, free2, 'CANCELLED')).json().status).toBe('CANCELLED');

    const taken = await ready();
    await pool.query(`UPDATE orders SET rider_id = $1, assigned_at = now() WHERE id = $2`, [a.riders[0].id, taken]);
    await pool.query(`UPDATE riders SET active_orders = 1 WHERE id = $1`, [a.riders[0].id]);
    const res = await setStatus(app, a.customers[0].token, taken, 'CANCELLED');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('RIDER_ASSIGNED');
    // Ops can still cancel; the rider's slot is freed.
    expect((await setStatus(app, a.admins![0].token, taken, 'CANCELLED')).json().status).toBe('CANCELLED');
    expect((await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [a.riders[0].id])).rows[0].active_orders).toBe(0);
  });

  it('gives every status before DELIVERED a way out (no order can be stuck)', () => {
    for (const s of STATUSES.filter((x) => x !== 'DELIVERED' && x !== 'CANCELLED')) {
      expect(TRANSITIONS.some((t) => t.from === s && t.to === 'CANCELLED'), s).toBe(true);
    }
  });
});

describe('payment webhook (M6)', () => {
  it('rejects a forged signature', async () => {
    const order = (await placeOrder(app, a)).json();
    const w = signedWebhook({ id: 'evt_forged', type: 'payment.succeeded', data: { order_id: order.id, amount: 240 } }, { secret: 'wrong' });
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', ...w });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('SIGNATURE_BAD_SIGNATURE');
  });

  it('rejects a replayed (stale) event', async () => {
    const order = (await placeOrder(app, a)).json();
    const w = signedWebhook({ id: 'evt_old', type: 'payment.succeeded', data: { order_id: order.id, amount: 240 } }, { t: Math.floor(Date.now() / 1000) - 3600 });
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', ...w });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('SIGNATURE_STALE_TIMESTAMP');
  });

  it('rejects a body tampered after signing', async () => {
    const order = (await placeOrder(app, a)).json();
    const w = signedWebhook({ id: 'evt_t', type: 'payment.succeeded', data: { order_id: order.id, amount: 240 } });
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', headers: w.headers, payload: w.payload.replace('240', '1') });
    expect(res.statusCode).toBe(401);
  });

  it('processes a duplicate delivery only once', async () => {
    const order = (await placeOrder(app, a)).json();
    const first = await pay(app, order.id, 240, 'evt_dup');
    const second = await pay(app, order.id, 240, 'evt_dup');
    expect(first.json()).toMatchObject({ received: true, duplicate: false, paid: true });
    expect(second.json()).toMatchObject({ received: true, duplicate: true });
  });

  // Found by the black-box test: an underpaid or zero payment used to mark the order paid.
  it.each([1, 0, 239.99])('rejects a payment of %s for a 240 order and leaves it unpaid', async (amount) => {
    const order = (await placeOrder(app, a)).json();
    const res = await pay(app, order.id, amount, `evt_under_${amount}_${order.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AMOUNT_MISMATCH');
    const after = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) });
    expect(after.json().paid).toBe(false);
    expect((await pay(app, order.id, 240, `evt_full_${order.id}`)).json().paid).toBe(true); // the full payment still works
  });

  it.each([240.0000001, 239.999])('rejects an amount of %s (not whole paise) for a 240 order', async (amount) => {
    const order = (await placeOrder(app, a)).json();
    const res = await pay(app, order.id, amount, `evt_paise_${amount}_${order.id}`);
    expect(res.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: auth(a.customers[0].token) })).json().paid).toBe(false);
  });

  it('does not mark a cancelled order paid', async () => {
    const order = (await placeOrder(app, a)).json();
    await setStatus(app, a.customers[0].token, order.id, 'CANCELLED');
    const res = await pay(app, order.id, 240, `evt_cancelled_${order.id}`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('ORDER_CANCELLED');
  });
});

describe('order input limits (black-box findings)', () => {
  const create = (payload: object) =>
    app.inject({ method: 'POST', url: '/api/orders', headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() }, payload: { restaurant_id: a.restaurants[0].id, ...payload } });

  it('rejects a total below the sum of the items, allows one above it', async () => {
    expect((await create({ items: [{ name: 'Biryani', quantity: 10, price: 500 }], total: 1 })).statusCode).toBe(400);
    expect((await create({ items: [{ name: 'Biryani', quantity: 1, price: 500 }], total: 540 })).json().total).toBe(540);
  });

  it.each([
    ['NUL in a name', { items: [{ name: 'a\u0000b', quantity: 1, price: 1 }] }],
    ['half a surrogate pair', { items: [{ name: '\ud800', quantity: 1, price: 1 }] }],
    ['huge quantity', { items: [{ name: 'x', quantity: 9007199254740991, price: 1 }] }],
    ['huge price', { items: [{ name: 'x', quantity: 1, price: 1e308 }] }],
    ['huge total', { items: [], total: 1e308 }],
    ['name too long', { items: [{ name: 'x'.repeat(201), quantity: 1, price: 1 }] }],
    ['items adding up past the total limit', { items: [{ name: 'x', quantity: 1000, price: 100000 }] }],
  ])('returns 400, not 500, for %s', async (_case, payload) => {
    const res = await create(payload);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('eval hook admins and webhook amount cap (round 3 findings)', () => {
  const evalActors = (headers: Record<string, string>) =>
    app.inject({ method: 'POST', url: '/api/eval/actors', headers, payload: { admins: 1, near: { lat: 1, lng: 1 } } });

  it('does not create an admin without the X-Eval-Admin-Secret header, or with a wrong one', async () => {
    for (const headers of [{}, { 'x-eval-admin-secret': 'wrong-secret-of-16+chars' }]) {
      const res = await evalActors(headers);
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
  });

  it('creates an admin with the right secret, and riders/customers need no secret', async () => {
    expect((await evalActors({ 'x-eval-admin-secret': config.EVAL_ADMIN_SECRET! })).json().admins).toHaveLength(1);
    const open = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 1, customers: 1, near: { lat: 1, lng: 1 } } });
    expect(open.statusCode).toBe(201);
  });

  it('accepts the bearer scheme in any letter case (RFC 9110)', async () => {
    const order = (await placeOrder(app, a)).json();
    for (const scheme of ['bearer', 'BEARER', 'Bearer']) {
      const res = await app.inject({ method: 'GET', url: `/api/orders/${order.id}`, headers: { authorization: `${scheme} ${a.customers[0].token}` } });
      expect(res.statusCode).toBe(200);
    }
  });

  it('rejects a webhook event id longer than 255 characters', async () => {
    const order = (await placeOrder(app, a)).json();
    expect((await pay(app, order.id, 240, 'e'.repeat(256))).statusCode).toBe(400);
  });

  it.each([1e10, 1e308])('returns 400, not 500, for a webhook amount of %s', async (amount) => {
    const order = (await placeOrder(app, a)).json();
    expect((await pay(app, order.id, amount, `evt_big_${amount}_${order.id}`)).statusCode).toBe(400);
  });
});

describe('other input limits (black-box findings, round 2)', () => {
  it('returns 400, not 500, for a huge prep_time_sec', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { role: 'restaurant', name: 'slow', location: { lat: 12.97, lng: 77.59 }, prep_time_sec: 9007199254740991 } });
    expect(res.statusCode).toBe(400);
  });

  it('answers a too-large body with the shared error format and its own code', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ role: 'customer', name: 'x'.repeat(2_000_000) }) });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('idempotency key expiry (IDEMPOTENCY_TTL_HOURS)', () => {
  const age = (key: string, hours: number) =>
    pool.query(`UPDATE idempotency_keys SET created_at = now() - make_interval(hours => $1) WHERE key = $2`, [hours, key]);

  it('a key older than the TTL creates a new order; a fresh one still replays', async () => {
    const key = randomUUID();
    const first = (await placeOrder(app, a, { key })).json();
    expect((await placeOrder(app, a, { key })).json().id).toBe(first.id);
    await age(key, config.IDEMPOTENCY_TTL_HOURS + 1);
    const again = await placeOrder(app, a, { key });
    expect(again.statusCode).toBe(201);
    expect(again.json().id).not.toBe(first.id);
  });

  it('the reaper deletes only expired keys', async () => {
    const [oldKey, newKey] = [randomUUID(), randomUUID()];
    await placeOrder(app, a, { key: oldKey });
    await placeOrder(app, a, { key: newKey });
    await age(oldKey, config.IDEMPOTENCY_TTL_HOURS + 1);
    expect(await reapIdempotencyKeys()).toBeGreaterThanOrEqual(1);
    const left = (await pool.query(`SELECT key FROM idempotency_keys WHERE key = ANY($1)`, [[oldKey, newKey]])).rows.map((r) => r.key);
    expect(left).toEqual([newKey]);
  });
});
