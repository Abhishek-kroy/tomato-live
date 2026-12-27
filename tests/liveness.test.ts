// Liveness: every order keeps moving. Black-box testing found a paid order stuck for good when its
// rider accepted and then went silent. These tests cover the "actor goes silent" cases, plus the
// accept-vs-cancel lock order and the ETA sent on assignment.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { redis, createRedis } from '../src/redis.js';
import { runDispatchTick } from '../src/dispatch/matcher.js';
import { orderChannel } from '../src/tracking/publish.js';
import { delayFor } from '../src/support/tools.js';
import { findOrder } from '../src/orders/service.js';
import { snapshot } from '../src/tracking/snapshot.js';
import { notifyRidersOffline } from '../src/tracking/notify.js';
import { auth, makeActors, pay, placeOrder, setStatus, setup, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setup();
});
afterAll(() => teardown(app));

let area = 0;
async function actors(riders: number): Promise<Actors> {
  area++;
  const near = { lat: -60 + ((area * 7) % 120), lng: -100 + area * 0.5 }; // a separate area per call
  const res = await app.inject({ method: 'POST', url: '/api/eval/actors', headers: { 'x-eval-admin-secret': process.env.EVAL_ADMIN_SECRET ?? '' }, payload: { riders, restaurants: 1, customers: 1, admins: 1, near, rider_capacity: 2 } });
  return res.json();
}

async function readyOrder(a: Actors): Promise<string> {
  const order = (await placeOrder(app, a)).json();
  await pay(app, order.id);
  await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
  await setStatus(app, a.restaurants[0].token, order.id, 'READY');
  return order.id;
}

const pendingOffer = async (orderId: string) =>
  (await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`, [orderId])).rows[0];
const accept = (a: Actors, riderId: string, offerId: string) => {
  const rider = a.riders.find((r) => r.id === riderId)!;
  return app.inject({ method: 'POST', url: `/api/riders/${riderId}/offers/${offerId}/accept`, headers: auth(rider.token) });
};
const goSilent = (riderId: string) => redis.zadd('riders:lastseen', Date.now() - 120_000, riderId);

describe('an assigned rider who goes offline', () => {
  it('before pickup: the order is released and offered to another rider; the slot is freed', async () => {
    const a = await actors(2);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    expect((await accept(a, offer.rider_id, offer.id)).statusCode).toBe(200);

    await goSilent(offer.rider_id);
    const tick = await runDispatchTick();
    expect(tick.released).toBe(1);

    const o = await findOrder(pool, id);
    expect(o).toMatchObject({ status: 'READY', rider_id: null });
    const rider = (await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [offer.rider_id])).rows[0];
    expect(rider.active_orders).toBe(0);
    const next = await pendingOffer(id);
    expect(next.rider_id).not.toBe(offer.rider_id); // the silent rider is not offered it again
    // The released rider can no longer pick it up.
    const silent = a.riders.find((r) => r.id === offer.rider_id)!;
    expect((await setStatus(app, silent.token, id, 'PICKED_UP')).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('after pickup: nothing is released, the delay reason says so, and ops can close it', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    const rider = a.riders[0];
    expect((await setStatus(app, rider.token, id, 'PICKED_UP')).statusCode).toBe(200);

    await goSilent(rider.id);
    await redis.zrem('riders:geo', rider.id); // what the offline sweeper does
    expect((await runDispatchTick()).released).toBe(0);
    const o = (await findOrder(pool, id))!;
    expect(o.rider_id).toBe(rider.id);
    expect((await delayFor(o)).reason).toBe('RIDER_OFFLINE');
    expect((await setStatus(app, a.admins![0].token, id, 'CANCELLED')).json().status).toBe('CANCELLED');
    expect((await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [rider.id])).rows[0].active_orders).toBe(0);
  });

  it('a rider who keeps pinging is not released within the pickup timeout', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    expect((await runDispatchTick()).released).toBe(0);
    expect((await findOrder(pool, id))!.rider_id).toBe(offer.rider_id);
  });

  it('a rider who keeps pinging but never picks up is released after the pickup timeout', async () => {
    const a = await actors(2);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    await redis.zadd('riders:lastseen', Date.now(), offer.rider_id); // still online
    await pool.query(`UPDATE orders SET assigned_at = now() - interval '21 minutes' WHERE id = $1`, [id]);

    expect((await runDispatchTick()).released).toBe(1);
    expect((await findOrder(pool, id))!).toMatchObject({ status: 'READY', rider_id: null });
    expect((await pendingOffer(id)).rider_id).not.toBe(offer.rider_id);
    // Still not offered to the released rider once the retry window has passed (found by the black-box breaker).
    await pool.query(`UPDATE offers SET status = 'EXPIRED' WHERE order_id = $1 AND status = 'PENDING'`, [id]);
    await pool.query(`UPDATE offers SET expires_at = now() - interval '1 hour', responded_at = now() - interval '1 hour' WHERE order_id = $1`, [id]);
    await runDispatchTick();
    const again = await pendingOffer(id);
    expect(again?.rider_id).not.toBe(offer.rider_id);
    const ev = await pool.query(`SELECT data FROM order_events WHERE order_id = $1 AND type = 'rider_released'`, [id]);
    expect(ev.rows[0].data.reason).toBe('no pickup in time');
  });
});

describe('tracking on assignment', () => {
  it('sends a status and a fresh eta when a rider accepts', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);

    const sub = createRedis();
    const events: { type: string; leg?: string }[] = [];
    await sub.subscribe(orderChannel(id));
    sub.on('message', (_c, m) => events.push(JSON.parse(m)));
    await accept(a, offer.rider_id, offer.id);
    await new Promise((r) => setTimeout(r, 200));
    await sub.quit();
    expect(events.map((e) => e.type)).toEqual(['status', 'eta']);
    expect(events[1].leg).toBe('to_restaurant');
  });
});

describe('ETA after a release', () => {
  it('does not count the released rider, who will never be offered the order again', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    await goSilent(offer.rider_id);
    expect((await runDispatchTick()).released).toBe(1);
    // The rider comes back: still online and near, but not eligible for this order.
    const rider = a.riders[0];
    const shop = (await pool.query(`SELECT lat, lng FROM restaurants WHERE id = $1`, [a.restaurants[0].id])).rows[0];
    await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: auth(rider.token), payload: { lat: shop.lat, lng: shop.lng } });
    const s = await snapshot((await findOrder(pool, id))!);
    expect(s.eta!.leg).toBe('waiting_for_rider');
  });
});

describe('rider offline after pickup', () => {
  it('sends the customer an eta event with no time, so the stream does not keep the old ETA', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    await setStatus(app, a.riders[0].token, id, 'PICKED_UP');

    const sub = createRedis();
    const got: unknown[] = [];
    await sub.subscribe(orderChannel(id));
    sub.on('message', (_c, m) => got.push(JSON.parse(m)));
    expect(await notifyRidersOffline([a.riders[0].id])).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    await sub.quit();
    expect(got).toContainEqual(expect.objectContaining({ type: 'eta', eta_seconds: null, leg: 'rider_offline' }));
  });
});

describe('privacy after the order is closed', () => {
  it('the customer no longer sees the rider location once the order is delivered', async () => {
    const a = await actors(1);
    const id = await readyOrder(a);
    await runDispatchTick();
    const offer = await pendingOffer(id);
    await accept(a, offer.rider_id, offer.id);
    const rider = a.riders[0];
    await setStatus(app, rider.token, id, 'PICKED_UP');
    await setStatus(app, rider.token, id, 'DELIVERED');
    await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: auth(rider.token), payload: { lat: 10, lng: 10 } });
    const t = await app.inject({ method: 'GET', url: `/api/orders/${id}/tracking`, headers: auth(a.customers[0].token) });
    expect(t.statusCode).toBe(200);
    expect(t.json().rider_location).toBeNull();
  });
});

describe('accept racing a cancel', () => {
  it('never deadlocks or fails: one wins, the other gets a clean 4xx', async () => {
    for (let i = 0; i < 10; i++) {
      const a = await actors(1);
      const id = await readyOrder(a);
      await runDispatchTick();
      const offer = await pendingOffer(id);
      const [acc, can] = await Promise.all([accept(a, offer.rider_id, offer.id), setStatus(app, a.admins![0].token, id, 'CANCELLED')]);
      expect(acc.statusCode).toBeLessThan(500);
      expect(can.statusCode).toBeLessThan(500);
      const o = (await findOrder(pool, id))!;
      const rider = (await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [offer.rider_id])).rows[0];
      // Whatever the order of events, a cancelled order holds no rider slot.
      if (o.status === 'CANCELLED') expect(rider.active_orders).toBe(0);
      else expect(rider.active_orders).toBe(1);
    }
  });
});

describe('invariants hook', () => {
  it('reports zero violations after all the races above', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/eval/invariants' });
    expect(res.json()).toEqual({ ok: true, orders_with_two_accepted_offers: 0, orders_assigned_without_accepted_offer: 0, riders_over_capacity: 0, riders_with_wrong_order_count: 0 });
  });
});

describe('service-level timeouts', () => {
  it('cancels a READY order no rider took, and an order never paid, after their timeouts', async () => {
    const solo = (await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 0, restaurants: 1, customers: 1, near: { lat: -50, lng: 10 } } })).json() as Actors;
    const unassigned = await readyOrder(solo);
    const unpaid = (await placeOrder(app, solo)).json().id;
    const fresh = (await placeOrder(app, solo)).json().id;
    await pool.query(`UPDATE orders SET ready_at = now() - interval '31 minutes' WHERE id = $1`, [unassigned]);
    await pool.query(`UPDATE orders SET created_at = now() - interval '61 minutes' WHERE id = $1`, [unpaid]);
    const paidIgnored = (await placeOrder(app, solo)).json().id;
    await pay(app, paidIgnored);
    await pool.query(`UPDATE orders SET paid_at = now() - interval '121 minutes' WHERE id = $1`, [paidIgnored]);
    const stuck = (await placeOrder(app, solo)).json().id;
    await pay(app, stuck);
    await setStatus(app, solo.restaurants[0].token, stuck, 'ACCEPTED');
    await pool.query(`UPDATE orders SET accepted_at = now() - interval '121 minutes' WHERE id = $1`, [stuck]);

    const tick = await runDispatchTick();
    expect(tick.autoCancelled).toBe(4);
    expect((await findOrder(pool, paidIgnored))!.cancel_reason).toBe('auto-cancelled: paid but not accepted by the restaurant within 7200 s');
    expect((await findOrder(pool, stuck))!.cancel_reason).toBe('auto-cancelled: not ready within 7200 s of being accepted');
    expect((await findOrder(pool, unassigned))!).toMatchObject({ status: 'CANCELLED', cancel_reason: 'auto-cancelled: no rider accepted within 1800 s' });
    expect((await findOrder(pool, unpaid))!).toMatchObject({ status: 'CANCELLED', cancel_reason: 'auto-cancelled: not paid within 3600 s' });
    expect((await findOrder(pool, fresh))!.status).toBe('PLACED');
  });

  it('cancels a lost delivery (picked up, rider offline for long), but not one whose rider still pings', async () => {
    const a = await actors(2);
    const pickedUp = async () => {
      const id = await readyOrder(a);
      await runDispatchTick();
      const offer = await pendingOffer(id);
      await accept(a, offer.rider_id, offer.id);
      const rider = a.riders.find((r) => r.id === offer.rider_id)!;
      await setStatus(app, rider.token, id, 'PICKED_UP');
      await pool.query(`UPDATE orders SET picked_up_at = now() - interval '3 hours' WHERE id = $1`, [id]);
      return { id, riderId: rider.id };
    };
    const lost = await pickedUp();
    await goSilent(lost.riderId); // before the second order, so it goes to the other rider
    const alive = await pickedUp();
    expect(alive.riderId).not.toBe(lost.riderId);
    await redis.zadd('riders:lastseen', Date.now(), alive.riderId);

    await runDispatchTick();
    expect((await findOrder(pool, lost.id))!.status).toBe('CANCELLED');
    expect((await findOrder(pool, alive.id))!.status).toBe('PICKED_UP');
    expect((await pool.query(`SELECT active_orders FROM riders WHERE id = $1`, [lost.riderId])).rows[0].active_orders).toBe(0);
  });
});
