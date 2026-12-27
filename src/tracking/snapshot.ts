// Current tracking state of one order: status, rider location and ETA.
import { pool } from '../db/pool.js';
import { config } from '../config.js';
import { getLocation } from '../locations/store.js';
import type { OrderRow } from '../orders/service.js';
import { computeEta, type Eta } from './eta.js';

export type Snapshot = {
  order_id: string;
  status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number } | null;
  eta: Eta | null;
};

export async function snapshot(o: OrderRow): Promise<Snapshot> {
  const prep = await pool.query<{ prep_time_sec: number }>('SELECT prep_time_sec FROM restaurants WHERE id = $1', [o.restaurant_id]);
  // Once the order is closed the rider is no longer this customer's business: no location (found by the black-box breaker).
  const closed = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  const riderAt = o.rider_id && !closed ? await getLocation(o.rider_id) : null;
  // The same riders the dispatcher leaves out (src/dispatch/matcher.ts), so the ETA never counts one who can't get it.
  const excluded = o.status === 'READY' && !o.rider_id
    ? (await pool.query<{ rider_id: string }>(
        `SELECT rider_id FROM offers WHERE order_id = $1
            AND (status = 'CANCELLED' OR (status = 'EXPIRED' AND expires_at > now() - make_interval(secs => $2)))`,
        [o.id, config.OFFER_RETRY_AFTER_SEC],
      )).rows.map((r) => r.rider_id)
    : [];
  const eta = await computeEta({
    status: o.status,
    rider_id: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    prepTimeSec: prep.rows[0]?.prep_time_sec ?? 0,
    acceptedAt: o.accepted_at,
    riderAt,
    paid: o.paid,
    excludeRiders: excluded,
  });
  return { order_id: o.id, status: o.status, rider_id: o.rider_id, rider_location: riderAt, eta };
}
