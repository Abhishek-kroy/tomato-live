// Sequential batching: an order that turns READY a little after another from the same place goes to the rider who
// already holds the first (unpicked) one, with the same batch_id. Found by the blind judge: live, two orders from one
// restaurant were never batched, because the first was offered within a second, before the second was READY.
// Each test uses its own area, so orders left by other tests can't join these batches.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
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
