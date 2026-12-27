import type { Actor } from '../auth.js';
import { assertSelf } from '../auth.js';
import { conflict, notFound } from '../errors.js';
import { pool, withTx } from '../db/pool.js';
import { redis } from '../redis.js';
import { riderOrdersKey } from '../locations/store.js';
import { logEvent, type OrderRow } from '../orders/service.js';
import { notifyOrderChanged } from '../tracking/notify.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('offers');

export async function listOffers(actor: Actor, riderId: string) {
  assertSelf(actor, riderId);
  const r = await pool.query<{ offer_id: string; order_id: string; batch_id: string | null; surge: boolean; expires_at: Date; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number }>(
    `SELECT f.id AS offer_id, f.order_id, f.batch_id, f.surge, f.expires_at, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`,
    [riderId],
  );
  return {
    offers: r.rows.map((o) => ({
      offer_id: o.offer_id,
      order_id: o.order_id,
      batch_id: o.batch_id,
      surge: o.surge,
      expires_at: o.expires_at,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    })),
  };
}

/**
 * Accepting an offer is one transaction of three guarded updates. Each one matches zero rows
 * if another request got there first, and any zero-row update rolls the whole thing back:
 *   1. the offer must still be PENDING and not past expires_at   -> else 409 OFFER_EXPIRED / OFFER_NOT_PENDING
 *   2. the rider must have a free slot (active_orders < capacity) -> else 409 RIDER_AT_CAPACITY
 *   3. the order must still have no rider                        -> else 409 ALREADY_ASSIGNED
 * Lock order is order -> offer -> rider, the same as a status change (order -> offers -> rider),
 * so an accept racing a cancel waits for it instead of deadlocking.
 */
export async function acceptOffer(actor: Actor, riderId: string, offerId: string): Promise<OrderRow> {
  assertSelf(actor, riderId);
  const order = await withTx(async (c) => {
    await c.query('SELECT 1 FROM orders WHERE id = (SELECT order_id FROM offers WHERE id = $1 AND rider_id = $2) FOR UPDATE', [offerId, riderId]);
    const offer = await c.query<{ order_id: string }>(
      `UPDATE offers SET status = 'ACCEPTED', responded_at = now()
        WHERE id = $1 AND rider_id = $2 AND status = 'PENDING' AND expires_at > now()
        RETURNING order_id`,
      [offerId, riderId],
    );
    if (!offer.rowCount) {
      const why = await c.query<{ status: string; late: boolean }>('SELECT status, expires_at <= now() AS late FROM offers WHERE id = $1 AND rider_id = $2', [offerId, riderId]);
      if (!why.rowCount) throw notFound('Offer');
      const { status, late } = why.rows[0];
      if (status === 'EXPIRED' || (status === 'PENDING' && late)) {
        throw conflict('OFFER_EXPIRED', 'The 30-second window to accept this offer has passed; the order went back to dispatch');
      }
      throw conflict('OFFER_NOT_PENDING', `This offer is already ${status.toLowerCase()}`);
    }

    const slot = await c.query('UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity', [riderId]);
    if (!slot.rowCount) throw conflict('RIDER_AT_CAPACITY', 'You are already carrying as many orders as you can');

    const assigned = await c.query<OrderRow>(
      `UPDATE orders SET rider_id = $1, assigned_at = now(), updated_at = now()
        WHERE id = $2 AND rider_id IS NULL AND status = 'READY' RETURNING *`,
      [riderId, offer.rows[0].order_id],
    );
    if (!assigned.rowCount) throw conflict('ALREADY_ASSIGNED', 'This order is no longer available');

    await logEvent(c, assigned.rows[0].id, 'assigned', { actorRole: 'rider', actorId: riderId, data: { offer_id: offerId } });
    return assigned.rows[0];
  });

  await redis.sadd(riderOrdersKey(riderId), order.id);
  // Assignment changes the ETA leg (waiting for a rider -> rider heading to the restaurant).
  await notifyOrderChanged(order);
  log.info({ order_id: order.id, rider_id: riderId, offer_id: offerId }, 'offer accepted, rider assigned');
  return order;
}
