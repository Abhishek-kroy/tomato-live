// ETA before a rider is assigned: the "rider assignment" stage (DoorDash's ETA breakdown).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/redis.js';
import { recordPing } from '../src/locations/store.js';
import { computeEta, travelSec } from '../src/tracking/eta.js';
import { makeActors, NEAR, setup, teardown, type Actors } from './helpers.js';

let app: FastifyInstance;
let a: Actors;
const pickup = NEAR;
const dropoff = { lat: NEAR.lat + 0.02, lng: NEAR.lng };
const riderAt = { lat: NEAR.lat + 0.03, lng: NEAR.lng }; // ~3.3 km from the restaurant, inside DISPATCH_RADIUS_KM
const eta = () => computeEta({ status: 'READY', rider_id: null, pickup, dropoff, prepTimeSec: 0, acceptedAt: null, riderAt: null });
const lastLeg = travelSec(pickup, dropoff);

beforeAll(async () => {
  app = await setup();
  a = await makeActors(app, { riders: 1 }, 1);
  await redis.zrem('riders:geo', a.riders[0].id); // the eval hook puts new riders online at `near`; start with none
});
afterAll(() => teardown(app));

describe('ETA while no rider is assigned', () => {
  it('uses ETA_ASSIGN_WAIT_SEC when no rider is in range', async () => {
    const e = (await eta())!;
    expect(e.leg).toBe('waiting_for_rider');
    expect(e.eta_seconds).toBe(Math.round(config.ETA_ASSIGN_WAIT_SEC + lastLeg + config.ETA_BUFFER_SEC));
  });

  it("adds the nearest free rider's trip to the restaurant", async () => {
    await recordPing(a.riders[0].id, riderAt);
    const e = (await eta())!;
    expect(e.leg).toBe('waiting');
    expect(e.eta_seconds).toBe(Math.round(travelSec(riderAt, pickup) + lastLeg + config.ETA_BUFFER_SEC));
  });

  it('ignores a rider who is at capacity', async () => {
    await pool.query('UPDATE riders SET active_orders = capacity WHERE id = $1', [a.riders[0].id]);
    expect((await eta())!.leg).toBe('waiting_for_rider');
  });
});

describe('ETA edge cases (round 3 findings)', () => {
  it('gives no ETA for an unpaid order, which cannot move yet', async () => {
    expect(await computeEta({ status: 'PLACED', rider_id: null, pickup, dropoff, prepTimeSec: 600, acceptedAt: null, riderAt: null, paid: false })).toBeNull();
  });

  it('estimates a picked-up order from the restaurant when the rider location is unknown', async () => {
    const e = (await computeEta({ status: 'PICKED_UP', rider_id: a.riders[0].id, pickup, dropoff, prepTimeSec: 0, acceptedAt: null, riderAt: null }))!;
    expect(e.leg).toBe('to_customer');
    expect(e.eta_seconds).toBe(Math.round(lastLeg + config.ETA_BUFFER_SEC));
  });
});
