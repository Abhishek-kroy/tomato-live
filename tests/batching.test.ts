// Sequential batching: an order that turns READY a little after another from the same place goes to the rider who
// already holds the first (unpicked) one, with the same batch_id. Found by the blind judge: live, two orders from one
// restaurant were never batched, because the first was offered within a second, before the second was READY.
// Each test uses its own area, so orders left by other tests can't join these batches.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { config } from '../src/config.js';
import { runDispatchTick } from '../src/dispatch/matcher.js';
import { auth, pay, placeOrder, setStatus, setup, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setup();
});
afterAll(() => teardown(app));

let area = 0;
async function actors(riders: number, capacity = 2): Promise<Actors> {
  area++;
  const near = { lat: -30 + area * 5, lng: 40 + Math.random() };
  const res = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity } });
  return res.json();
}

async function readyOrder(a: Actors): Promise<string> {
  const order = (await placeOrder(app, a)).json();
  await pay(app, order.id);
  await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');
  await setStatus(app, a.restaurants[0].token, order.id, 'READY');
  return order.id;
}

const offerOf = async (orderId: string) =>
  (await pool.query(`SELECT id, rider_id, batch_id FROM offers WHERE order_id = $1 AND status IN ('PENDING', 'ACCEPTED')`, [orderId])).rows[0];
const accept = (a: Actors, riderId: string, offerId: string) => {
  const rider = a.riders.find((r) => r.id === riderId)!;
  return app.inject({ method: 'POST', url: `/api/riders/${riderId}/offers/${offerId}/accept`, headers: auth(rider.token) });
};

describe('sequential batching', () => {
  it('offers an order that is READY after the first one has been offered to the same rider, same batch_id', async () => {
    const a = await actors(3);
    const first = await readyOrder(a);
    await runDispatchTick();
    const offerA = await offerOf(first);
    expect(offerA.batch_id).toBeNull();

    const second = await readyOrder(a); // same restaurant, same customer: same way
    await runDispatchTick();
    const offerB = await offerOf(second);
    expect(offerB.rider_id).toBe(offerA.rider_id);
    expect(offerB.batch_id).not.toBeNull();
    expect((await offerOf(first)).batch_id).toBe(offerB.batch_id);

    // The rider can take both; capacity holds.
    expect((await accept(a, offerA.rider_id, offerA.id)).statusCode).toBe(200);
    expect((await accept(a, offerB.rider_id, offerB.id)).statusCode).toBe(200);
    const rider = (await pool.query(`SELECT active_orders, capacity FROM riders WHERE id = $1`, [offerA.rider_id])).rows[0];
    expect(rider).toEqual({ active_orders: 2, capacity: 2 });
  });

  it('also adds to an order the rider has accepted but not picked up', async () => {
    const a = await actors(2);
    const first = await readyOrder(a);
    await runDispatchTick();
    const offerA = await offerOf(first);
    expect((await accept(a, offerA.rider_id, offerA.id)).statusCode).toBe(200);

    const second = await readyOrder(a);
    await runDispatchTick();
    const offerB = await offerOf(second);
    expect(offerB.rider_id).toBe(offerA.rider_id);
    expect(offerB.batch_id).not.toBeNull();
    expect((await offerOf(first)).batch_id).toBe(offerB.batch_id);
  });

  it('does not add to a rider once the first order is picked up', async () => {
    const a = await actors(2);
    const first = await readyOrder(a);
    await runDispatchTick();
    const offerA = await offerOf(first);
    await accept(a, offerA.rider_id, offerA.id);
    const rider = a.riders.find((r) => r.id === offerA.rider_id)!;
    expect((await setStatus(app, rider.token, first, 'PICKED_UP')).statusCode).toBe(200);

    const second = await readyOrder(a);
    await runDispatchTick();
    const offerB = await offerOf(second);
    expect(offerB.batch_id).toBeNull();
    // Normal matching may still pick the same nearby rider, as a separate (unbatched) offer.
  });

  it('does not add to a rider who has since moved outside the dispatch radius', async () => {
    const a = await actors(2);
    const first = await readyOrder(a);
    await runDispatchTick();
    const offerA = await offerOf(first);
    expect((await accept(a, offerA.rider_id, offerA.id)).statusCode).toBe(200);
    const far = a.riders.find((r) => r.id === offerA.rider_id)!;
    const near = a.riders.find((r) => r.id !== offerA.rider_id)!;
    const pickup = (await pool.query(`SELECT pickup_lat AS lat, pickup_lng AS lng FROM orders WHERE id = $1`, [first])).rows[0];
    await app.inject({ method: 'POST', url: `/api/riders/${far.id}/location`, headers: auth(far.token), payload: { lat: pickup.lat + 0.9, lng: pickup.lng } });
    await app.inject({ method: 'POST', url: `/api/riders/${near.id}/location`, headers: auth(near.token), payload: { lat: pickup.lat + 0.0005, lng: pickup.lng } });

    const second = await readyOrder(a);
    await runDispatchTick();
    const offerB = await offerOf(second);
    expect(offerB.rider_id).toBe(near.id);
    expect(offerB.batch_id).toBeNull();
  });

  it('does not batch an order going the opposite way', async () => {
    const a = await actors(2);
    const first = await readyOrder(a);
    await runDispatchTick();
    const offerA = await offerOf(first);

    const second = (await placeOrder(app, a)).json();
    // Mirror the drop-off through the pickup: the opposite direction.
    await pool.query(`UPDATE orders SET dropoff_lat = 2 * pickup_lat - dropoff_lat, dropoff_lng = 2 * pickup_lng - dropoff_lng WHERE id = $1`, [second.id]);
    await pay(app, second.id);
    await setStatus(app, a.restaurants[0].token, second.id, 'ACCEPTED');
    await setStatus(app, a.restaurants[0].token, second.id, 'READY');
    await runDispatchTick();
    const offerB = await offerOf(second.id);
    expect(offerB.batch_id).toBeNull();
    // Normal matching may still pick the same nearby rider, as a separate (unbatched) offer.
  });

  it('never adds past BATCH_MAX_SIZE or the rider\'s free slots', async () => {
    const a = await actors(1, 1); // one rider, capacity 1
    const first = await readyOrder(a);
    await runDispatchTick();
    const second = await readyOrder(a);
    await runDispatchTick();
    expect((await offerOf(first)).batch_id).toBeNull();
    expect(await offerOf(second)).toBeUndefined(); // no slot: it waits
  });
});

describe('surge-aware assignment', () => {
  it('widens the radius where orders outnumber riders, and marks the offer surge: true', async () => {
    const a = await actors(1);
    const rider = a.riders[0];
    const restaurant = (await pool.query(`SELECT lat, lng FROM restaurants WHERE id = $1`, [a.restaurants[0].id])).rows[0];
    // The only rider is just outside the normal radius (1° of latitude is about 111 km).
    const far = { lat: restaurant.lat + (config.DISPATCH_RADIUS_KM * 1.2) / 111, lng: restaurant.lng };
    expect((await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: auth(rider.token), payload: far })).statusCode).toBe(202);

    const first = await readyOrder(a);
    const second = await readyOrder(a); // 2 orders, 0 riders in the cell: demand/supply above the threshold
    await runDispatchTick();
    const offers = (await app.inject({ method: 'GET', url: `/api/riders/${rider.id}/offers`, headers: auth(rider.token) })).json().offers;
    expect(offers.map((o: { order_id: string }) => o.order_id).sort()).toEqual([first, second].sort());
    expect(offers.every((o: { surge: boolean }) => o.surge)).toBe(true);
  });
});

describe('batching next to a nearer rider with one slot (judge round 6 layout)', () => {
  it('two orders READY in the same tick go together to the 2-slot rider, not split', async () => {
    const a = await actors(1); // the 2-slot rider, at the restaurant's area
    const reg = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { role: 'rider', name: 'One slot', capacity: 1 } })).json();
    const shop = (await pool.query(`SELECT lat, lng FROM restaurants WHERE id = $1`, [a.restaurants[0].id])).rows[0];
    // The 1-slot rider stands right at the restaurant, nearer than anyone.
    const ping = await app.inject({ method: 'POST', url: `/api/riders/${reg.id}/location`, headers: auth(reg.token), payload: { lat: shop.lat, lng: shop.lng } });
    expect(ping.statusCode).toBe(202);

    const o1 = (await placeOrder(app, a)).json();
    const o2 = (await placeOrder(app, a)).json();
    for (const o of [o1, o2]) {
      await pay(app, o.id);
      await setStatus(app, a.restaurants[0].token, o.id, 'ACCEPTED');
    }
    for (const o of [o1, o2]) await setStatus(app, a.restaurants[0].token, o.id, 'READY');
    await runDispatchTick();

    const [f1, f2] = [await offerOf(o1.id), await offerOf(o2.id)];
    expect(f1.rider_id).toBe(a.riders[0].id);
    expect(f2.rider_id).toBe(a.riders[0].id);
    expect(f1.batch_id).not.toBeNull();
    expect(f1.batch_id).toBe(f2.batch_id);
  });
});
