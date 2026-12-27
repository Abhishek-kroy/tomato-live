// Schema fuzzing: every field of every write endpoint gets every bad value, one at a time.
// Rule checked: a bad value is a client error in the shared error format, never a 500.
// Each round of black-box testing found new bad values (lat 86, amount 1e10, NUL in a name); this test
// covers the whole class instead of one value at a time.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { auth, makeActors, pay, placeOrder, setup, signedWebhook, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
let a: Actors;
beforeAll(async () => {
  app = await setup();
  a = await makeActors(app, { riders: 1, restaurants: 1, customers: 1 });
});
afterAll(() => teardown(app));

const BAD: unknown[] = [
  null, true, '', '   ', 'a\u0000b', '\u0000', 'x\u0007y', '\ud800', 'abc', '-1', -1, 0, 1e308, '1e400', -1e308, 1.0000001,
  'NaN', 'Infinity', [], [1], {}, { a: 1 }, 'x'.repeat(10_000), '12', 12,
];

// Every leaf path of a JSON value, e.g. ["items", 0, "price"].
function leaves(v: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(v)) return v.flatMap((x, i) => leaves(x, [...path, i]));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => leaves(x, [...path, k]));
  return [path];
}

function withValue(v: unknown, path: (string | number)[], value: unknown): unknown {
  const copy = structuredClone(v) as Record<string | number, unknown>;
  let node = copy;
  for (const k of path.slice(0, -1)) node = node[k] as Record<string | number, unknown>;
  node[path[path.length - 1]] = value;
  return copy;
}

type Case = { name: string; url: () => string; headers: () => Record<string, string>; body: () => object; signed?: boolean };

async function send(c: Case, body: unknown) {
  if (c.signed) {
    const w = signedWebhook(body as object);
    return app.inject({ method: 'POST', url: c.url(), ...w });
  }
  return app.inject({ method: 'POST', url: c.url(), headers: { ...c.headers(), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
}

let orderId = '';
const cases: Case[] = [
  {
    name: 'POST /api/orders',
    url: () => '/api/orders',
    headers: () => ({ ...auth(a.customers[0].token), 'idempotency-key': randomUUID() }),
    body: () => ({ restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', quantity: 2, price: 120 }], total: 240, dropoff: { lat: 12.97, lng: 77.6 } }),
  },
  {
    name: 'POST /api/orders/:id/status',
    url: () => `/api/orders/${orderId}/status`,
    headers: () => auth(a.customers[0].token),
    body: () => ({ status: 'CANCELLED', reason: 'changed my mind' }),
  },
  {
    name: 'POST /api/riders/:id/location',
    url: () => `/api/riders/${a.riders[0].id}/location`,
    headers: () => auth(a.riders[0].token),
    body: () => ({ lat: 12.97, lng: 77.6 }),
  },
  {
    name: 'POST /api/auth/register',
    url: () => '/api/auth/register',
    headers: () => ({}),
    body: () => ({ role: 'restaurant', name: 'Cafe', location: { lat: 12.97, lng: 77.6 }, prep_time_sec: 600 }),
  },
  {
    name: 'POST /api/eval/actors',
    url: () => '/api/eval/actors',
    headers: () => ({}),
    body: () => ({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.6 }, rider_capacity: 2 }),
  },
  {
    name: 'POST /api/payments/webhook',
    url: () => '/api/payments/webhook',
    headers: () => ({}),
    body: () => ({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 240 } }),
    signed: true,
  },
];

describe('schema fuzzing: no bad value is a 500', () => {
  for (const c of cases) {
    it(c.name, async () => {
      const failures: string[] = [];
      for (const path of leaves(c.body())) {
        for (const value of BAD) {
          orderId = (await placeOrder(app, a)).json().id; // a fresh PLACED order for the status and webhook cases
          const res = await send(c, withValue(c.body(), path, value));
          const body = res.json();
          const formatOk = res.statusCode < 400 || (typeof body?.error?.code === 'string' && typeof body?.error?.message === 'string');
          if (res.statusCode >= 500 || !formatOk) failures.push(`${path.join('.')} = ${JSON.stringify(value)?.slice(0, 30)} -> ${res.statusCode} ${res.body.slice(0, 120)}`);
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);
  }

  it('a free order is rejected (nothing would need paying)', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Water', quantity: 1, price: 0 }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('items that are not a list are rejected, not read as no items', async () => {
    for (const items of ['x', 123, { a: 1 }, null, true]) {
      const res = await app.inject({
        method: 'POST', url: '/api/orders',
        headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
        payload: { restaurant_id: a.restaurants[0].id, items, total: 100 },
      });
      expect(res.statusCode, JSON.stringify(items)).toBe(400);
    }
  });

  it('an Idempotency-Key with a control character is rejected', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': 'a\tb' },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', quantity: 1, price: 10 }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a name of only zero-width spaces is rejected', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { role: 'customer', name: '\u200b\u200b' } });
    expect(res.statusCode).toBe(400);
  });

  it('a delivery far beyond any rider is rejected', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', quantity: 1, price: 10 }], dropoff: { lat: 51.5, lng: -0.12 } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/km from the restaurant/);
  });

  it('a form-encoded status change gets 415 UNSUPPORTED_MEDIA_TYPE', async () => {
    const order = (await placeOrder(app, a)).json();
    const res = await app.inject({ method: 'POST', url: `/api/orders/${order.id}/status`, headers: { ...auth(a.restaurants[0].token), 'content-type': 'application/x-www-form-urlencoded' }, payload: 'status=ACCEPTED' });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('public sign-up cannot make a rider with a large capacity', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { role: 'rider', name: 'Big', capacity: 10 } });
    expect(res.statusCode).toBe(400);
  });

  it('a JSON body sent as text/plain gets 415, not 400', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID(), 'content-type': 'text/plain' },
      payload: JSON.stringify({ restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', quantity: 1, price: 10 }] }),
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('a name with a bidi override is rejected', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: '\u202Egnp.exe', quantity: 1, price: 10 }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('an empty-string price is not read as 0', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { ...auth(a.customers[0].token), 'idempotency-key': randomUUID() },
      payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Dosa', quantity: 1, price: '' }], total: 10 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('a webhook that is not JSON gets 415, not a signature error', async () => {
    const order = (await placeOrder(app, a)).json();
    const w = signedWebhook({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 240 } });
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', payload: w.payload, headers: { ...w.headers, 'content-type': 'text/plain' } });
    expect(res.statusCode).toBe(415);
    expect((await pay(app, order.id)).statusCode).toBe(200);
  });
});

describe('root URL', () => {
  it('redirects to the API docs', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/docs');
  });
});
