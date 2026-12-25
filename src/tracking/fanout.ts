// After a rider ping: push the new location and a fresh ETA to every order the rider is carrying.
import { pool } from '../db/pool.js';
import { redis } from '../redis.js';
import { riderOrdersKey } from '../locations/store.js';
import type { Point } from '../geo.js';
import { computeEta } from './eta.js';
import { publish } from './publish.js';

export async function fanOutRiderLocation(riderId: string, at: Point): Promise<void> {
  const orderIds = await redis.smembers(riderOrdersKey(riderId));
  if (!orderIds.length) return;
  const r = await pool.query(
    `SELECT o.id, o.status, o.rider_id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.accepted_at, s.prep_time_sec
       FROM orders o JOIN restaurants s ON s.id = o.restaurant_id
      WHERE o.id = ANY($1) AND o.rider_id = $2`,
    [orderIds, riderId],
  );
  const nowIso = new Date().toISOString();
  for (const o of r.rows) {
    await publish(o.id, { type: 'location', lat: at.lat, lng: at.lng, at: nowIso });
    const eta = await computeEta({
      status: o.status,
      rider_id: o.rider_id,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
      prepTimeSec: o.prep_time_sec,
      acceptedAt: o.accepted_at,
      riderAt: at,
    });
    if (eta) await publish(o.id, { type: 'eta', ...eta });
  }
}
