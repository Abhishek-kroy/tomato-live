import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { KeyPool } from '../src/support/keypool.js';
import { classifyDelay } from '../src/support/delay.js';
import { detectIntent } from '../src/support/service.js';
import { checkGrounding } from '../src/support/grounding.js';
import { pool } from '../src/db/pool.js';
import { auth, makeActors, pay, placeOrder, setStatus, setup, teardown, type Actors } from './helpers.js';

describe('Gemini key pool', () => {
  const opts = { rpm: 2, cooldownSec: 60, breakerFailures: 3 };

  it('spreads requests and respects the per-key rate', () => {
    const p = new KeyPool(['a', 'b'], opts, 0);
    const picks = [p.pick(0), p.pick(0), p.pick(0), p.pick(0), p.pick(0)];
    expect(picks.slice(0, 4).sort()).toEqual(['a', 'a', 'b', 'b']);
    expect(picks[4]).toBeNull(); // 2 keys × 2 rpm used up
    expect(p.pick(30_000)).not.toBeNull(); // half a minute refills one token per key
  });

  it('cools a key down after a 429 and fails over to the other', () => {
    const p = new KeyPool(['a', 'b'], opts, 0);
    p.failure('a', true, 0);
    expect(p.pick(1000)).toBe('b');
    expect(p.pick(1000)).toBe('b');
    expect(p.pick(1000)).toBeNull();
    expect(p.pick(61_000)).not.toBeNull();
  });

  it('opens the breaker after repeated errors', () => {
    const p = new KeyPool(['a'], { ...opts, rpm: 100 }, 0);
    for (let i = 0; i < 3; i++) p.failure('a', false, 0);
    expect(p.pick(1)).toBeNull();
    expect(p.pick(60_001)).toBe('a');
  });
});

describe('delay classifier', () => {
  const base = {
    paid: true, rider_id: null, accepted_at: null, ready_at: null, picked_up_at: null, prep_time_sec: 600,
    pickup: { lat: 12.97, lng: 77.59 }, dropoff: { lat: 12.98, lng: 77.6 }, riderAt: null,
  };
  const ago = (s: number) => new Date(Date.now() - s * 1000);

  it.each([
    [{ ...base, status: 'PLACED', paid: false, created_at: ago(600) }, 'PAYMENT_PENDING'],
    [{ ...base, status: 'ACCEPTED', created_at: ago(3000), accepted_at: ago(2000) }, 'RESTAURANT_SLOW'],
    [{ ...base, status: 'READY', created_at: ago(3000), ready_at: ago(300) }, 'NO_RIDER_AVAILABLE'],
    [{ ...base, status: 'READY', rider_id: 'r', created_at: ago(100), ready_at: ago(60), riderAt: { lat: 13.1, lng: 77.59 } }, 'RIDER_FAR'],
    [{ ...base, status: 'PICKED_UP', rider_id: 'r', created_at: ago(5000), picked_up_at: ago(4000), riderAt: { lat: 12.975, lng: 77.595 } }, 'IN_TRANSIT_SLOW'],
    [{ ...base, status: 'READY', rider_id: 'r', created_at: ago(100), ready_at: ago(60), riderAt: null }, 'RIDER_OFFLINE'],
    [{ ...base, status: 'PICKED_UP', rider_id: 'r', created_at: ago(100), picked_up_at: ago(60), riderAt: null }, 'RIDER_OFFLINE'],
    [{ ...base, status: 'PLACED', paid: false, created_at: ago(5) }, 'PAYMENT_PENDING'], // the customer is told at once
    [{ ...base, status: 'READY', created_at: ago(100), ready_at: ago(10) }, 'ON_TIME'],
    [{ ...base, status: 'CANCELLED', created_at: ago(100) }, 'CLOSED'],
  ])('classifies %#', (input, reason) => {
    expect(classifyDelay(input as never).reason).toBe(reason);
  });

  it('flags an unpaid order for ops only after DELAY_PAYMENT_PENDING_SEC', () => {
    const fresh = { ...base, status: 'PLACED', paid: false, created_at: ago(5) };
    expect(classifyDelay(fresh as never, Date.now(), 'ops').reason).toBe('ON_TIME');
    expect(classifyDelay({ ...fresh, created_at: ago(600) } as never, Date.now(), 'ops').reason).toBe('PAYMENT_PENDING');
  });
});

describe('intent detection', () => {
  it.each([
    ['where is my order?', 'where'],
    ['why is it late', 'why_late'],
    ['my food is taking so long', 'why_late'],
    ['hello', 'other'],
  ])('%s -> %s', (q, intent) => expect(detectIntent(q)).toBe(intent));
});

describe('grounding check on AI answers', () => {
  const tools = ['get_order_status'];
  it.each([
    ['Your order is picked up and on its way to you.', 'PICKED_UP', true],
    ['Your order is being prepared by the restaurant.', 'ACCEPTED', true],
    ['Your order is on its way and has not been delivered yet.', 'PICKED_UP', true],
    ['It will be delivered once the rider picks it up; it is ready now.', 'READY', true],
    ['Your order has been delivered.', 'PICKED_UP', false], // invented terminal status
    ['Your order was cancelled.', 'ACCEPTED', false],
    ['Your order is on its way.', 'ACCEPTED', false], // wrong status
    ['Sorry, I could not find that.', 'READY', false], // does not state the real status
    ["I'm sorry, but your order has been cancelled so it won't be delivered.", 'CANCELLED', true], // real Gemini answer
    ['Your order was cancelled, so it isn’t being prepared or delivered.', 'CANCELLED', true], // real Groq answer, curly apostrophe
    ['Your order is placed; estimated delivery 05:03 AM.', 'PLACED', false], // clock time (UTC on the server)
    ['Your order is not ready yet.', 'READY', false], // a negated status is not the status
    ['It is not picked up yet, but it is ready at the restaurant.', 'READY', true],
  ] as const)('%s (real %s) -> %s', (answer, status, ok) => {
    expect(checkGrounding(answer, status, tools).ok).toBe(ok);
  });

  it('rejects an answer that used no tool', () => {
    expect(checkGrounding('Your order is delivered.', 'DELIVERED', [])).toEqual({ ok: false, reason: 'no tool call' });
  });

  it('with a lost rider, an answer that promises a time without saying so is rejected', () => {
    const promise = 'Your order has been picked up and is on its way to you! It should arrive in about 5 minutes.';
    expect(checkGrounding(promise, 'PICKED_UP', tools, 'RIDER_OFFLINE').ok).toBe(false);
    expect(checkGrounding('Your order is picked up, but we lost contact with the rider; support has been alerted.', 'PICKED_UP', tools, 'RIDER_OFFLINE').ok).toBe(true);
    expect(checkGrounding(promise, 'PICKED_UP', tools, 'ON_TIME').ok).toBe(true);
    // Real Groq answer on a cancelled order (black-box breaker): the lost rider was invented.
    expect(checkGrounding('Your order has been delivered; there is no location available for the rider now.', 'DELIVERED', tools, 'CLOSED').ok).toBe(true);
    expect(checkGrounding('Your order has been cancelled. We’ve lost contact with the rider, so we can’t provide an arrival time.', 'CANCELLED', tools, 'CLOSED').ok).toBe(false);
  });
});

describe('POST /api/support/ask (M7), no Gemini keys -> grounded fallback', () => {
  let app: FastifyInstance;
  let a: Actors;
  beforeAll(async () => {
    app = await setup();
    a = await makeActors(app, { riders: 1, restaurants: 1, customers: 2, admins: 1 });
  });
  afterAll(() => teardown(app));

  const askQ = (token: string, question: string, order_id?: string) =>
    app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(token), payload: { question, order_id } });

  it('answers "where" from the real status', async () => {
    const order = (await placeOrder(app, a)).json();
    await pay(app, order.id);
    await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
    const res = await askQ(a.customers[0].token, 'Where is my order?', order.id);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ source: 'fallback', intent: 'where', facts: { status: 'ACCEPTED' } });
    expect(body.answer).toContain('being prepared');
  });

  it('explains a real delay reason', async () => {
    const order = (await placeOrder(app, a)).json();
    await pool.query(`UPDATE orders SET created_at = now() - interval '1 hour' WHERE id = $1`, [order.id]);
    const body = (await askQ(a.customers[0].token, 'why is it late?', order.id)).json();
    expect(body.facts.delay.reason).toBe('PAYMENT_PENDING');
    expect(body.answer).toContain('Payment has not been confirmed');
  });

  it("never answers about someone else's order", async () => {
    const order = (await placeOrder(app, a)).json();
    const res = await askQ(a.customers[1].token, 'where is it?', order.id);
    expect(res.statusCode).toBe(404);
  });

  it('gives ops a delay report', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/admin/delays', headers: auth(a.admins![0].token) });
    expect(res.statusCode).toBe(200);
    expect(res.json().counts.PAYMENT_PENDING).toBeGreaterThanOrEqual(1);
  });
});
