import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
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

  it('validates input', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/orders', headers: auth(a.customers[0].token), payload: { restaurant_id: 'nope', items: [] } });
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
    const res = await setStatus(app, a.restaurants[0].token, order.id, 'DELIVERED');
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
});
