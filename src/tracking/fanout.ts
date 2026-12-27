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

/**
 * Rebuilds every rider's "orders I carry" set from Postgres (the source of truth). The bundled Redis keeps
 * nothing across a restart, so without this, riders assigned before a restart stop pushing live location.
 * SADD is idempotent, so running it against a Redis that still has the sets is harmless. Returns the order count.
 */
export async function rebuildRiderOrderSets(): Promise<number> {
  const r = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')`,
  );
  if (!r.rowCount) return 0;
  const tx = redis.multi();
  for (const o of r.rows) tx.sadd(riderOrdersKey(o.rider_id), o.id);
  await tx.exec();
  return r.rowCount;
}
