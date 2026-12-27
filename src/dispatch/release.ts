// Releases orders whose assigned rider went offline before pickup, so they go back to dispatch.
// Same rule as an unanswered offer: until the food is picked up, the order is not tied to one rider
// (FoodMatch keeps an assigned order open to reassignment until pickup). After pickup the food is with
// the rider, so nothing is released; the delay classifier reports RIDER_OFFLINE and ops can cancel.
import { config } from '../config.js';
import { pool, withTx } from '../db/pool.js';
import { redis } from '../redis.js';
import { riderOrdersKey } from '../locations/store.js';
import { changeStatus, logEvent, releaseRider, type OrderRow } from '../orders/service.js';
import type { Actor } from '../auth.js';
import { AppError } from '../errors.js';
import { notifyOrderChanged } from '../tracking/notify.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('dispatch');
const startedAt = Date.now();

export async function releaseOfflineRiders(now = Date.now()): Promise<number> {
  // Redis keeps no data across a restart, so right after one every rider looks offline.
  // Give riders one offline window to ping again before judging them.
  if (now - startedAt < config.RIDER_RELEASE_GRACE_SEC * 1000) return 0;

  const r = await pool.query<{ id: string; rider_id: string; assigned_at: Date }>(
    `SELECT id, rider_id, assigned_at FROM orders WHERE status = 'READY' AND rider_id IS NOT NULL ORDER BY assigned_at LIMIT 1000`,
  );
  if (!r.rowCount) return 0;
  const seen = await redis.zmscore('riders:lastseen', ...r.rows.map((o) => o.rider_id));
  const cutoff = now - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  // Also a rider who keeps pinging but has not picked up within RIDER_PICKUP_TIMEOUT_SEC of accepting:
  // otherwise one rider account could hold orders for ever (0 turns this rule off).
  const pickupCutoff = now - config.RIDER_PICKUP_TIMEOUT_SEC * 1000;
  const gone = r.rows
    .map((o, i) => ({
      ...o,
      reason: seen[i] === null || Number(seen[i]) < cutoff ? 'rider offline'
        : config.RIDER_PICKUP_TIMEOUT_SEC > 0 && o.assigned_at.getTime() < pickupCutoff ? 'no pickup in time' : null,
    }))
    .filter((o) => o.reason);

  let released = 0;
  for (const { id, rider_id, reason } of gone) {
    // Lock order: order -> offer -> rider, the same as a status change and an accept.
    const order = await withTx(async (c) => {
      const u = await c.query<OrderRow>(
        `UPDATE orders SET rider_id = NULL, assigned_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'READY' AND rider_id = $2 RETURNING *`,
        [id, rider_id],
      );
      if (!u.rowCount) return null; // picked up or cancelled meanwhile
      // CANCELLED also keeps this rider off this order for good (see loadDispatchableOrders).
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND rider_id = $2 AND status = 'ACCEPTED'`, [id, rider_id]);
      await releaseRider(c, rider_id);
      await logEvent(c, id, 'rider_released', { actorRole: 'system', data: { rider_id, reason } });
      return u.rows[0];
    });
    if (!order) continue;
    released++;
    await redis.srem(riderOrdersKey(rider_id), id);
    await notifyOrderChanged(order);
    log.warn({ order_id: id, rider_id, reason }, 'assigned rider released before pickup; order back to dispatch');
  }
  return released;
}

// Ops acting as the system: the nil UUID marks these cancels in the order's audit trail.
const SYSTEM: Actor = { id: '00000000-0000-0000-0000-000000000000', role: 'admin' };

/**
 * Service-level timeouts, so an order nobody can complete does not stay open for ever:
 *   READY with no rider for UNASSIGNED_CANCEL_AFTER_SEC -> cancelled (no rider took it)
 *   PLACED and unpaid for UNPAID_CANCEL_AFTER_SEC      -> cancelled (like a payment session expiring)
 *   ACCEPTED and not READY, or paid and not ACCEPTED, for STUCK_ACCEPTED_CANCEL_AFTER_SEC -> cancelled (the restaurant
 *     never acted on it)
 *   PICKED_UP, rider offline, LOST_DELIVERY_CANCEL_AFTER_SEC after pickup -> cancelled (a lost delivery;
 *     ops get a long window to reach the rider first, and a rider who is still pinging is never cut off)
 * 0 turns a rule off.
 */
export async function cancelStaleOrders(): Promise<number> {
  const r = await pool.query<{ id: string; why: string }>(
    `SELECT id, 'no rider accepted within ' || $1::int || ' s' AS why FROM orders
      WHERE $1::int > 0 AND status = 'READY' AND rider_id IS NULL AND ready_at < now() - make_interval(secs => $1::int)
     UNION ALL
     SELECT id, 'not paid within ' || $2::int || ' s' FROM orders
      WHERE $2::int > 0 AND status = 'PLACED' AND NOT paid AND created_at < now() - make_interval(secs => $2::int)
     UNION ALL
     SELECT id, 'not ready within ' || $3::int || ' s of being accepted' FROM orders
      WHERE $3::int > 0 AND status = 'ACCEPTED' AND accepted_at < now() - make_interval(secs => $3::int)
     UNION ALL
     SELECT id, 'paid but not accepted by the restaurant within ' || $3::int || ' s' FROM orders
      WHERE $3::int > 0 AND status = 'PLACED' AND paid AND paid_at < now() - make_interval(secs => $3::int)
     LIMIT 50`,
    [config.UNASSIGNED_CANCEL_AFTER_SEC, config.UNPAID_CANCEL_AFTER_SEC, config.STUCK_ACCEPTED_CANCEL_AFTER_SEC],
  );
  const lost = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders
      WHERE $1::int > 0 AND status = 'PICKED_UP' AND picked_up_at < now() - make_interval(secs => $1::int)
      ORDER BY picked_up_at LIMIT 50`,
    [config.LOST_DELIVERY_CANCEL_AFTER_SEC],
  );
  if (lost.rowCount) {
    const seen = await redis.zmscore('riders:lastseen', ...lost.rows.map((o) => o.rider_id));
    const cutoff = Date.now() - config.RIDER_OFFLINE_AFTER_SEC * 1000;
    lost.rows.forEach((o, i) => {
      if (seen[i] === null || Number(seen[i]) < cutoff) r.rows.push({ id: o.id, why: `rider offline and not delivered within ${config.LOST_DELIVERY_CANCEL_AFTER_SEC} s of pickup` });
    });
  }

  let cancelled = 0;
  for (const { id, why } of r.rows) {
    try {
      await changeStatus(SYSTEM, id, 'CANCELLED', `auto-cancelled: ${why}`);
      cancelled++;
    } catch (err) {
      // A rider accepted or payment arrived meanwhile: the guarded update lost, which is fine.
      if (!(err instanceof AppError)) throw err;
    }
  }
  if (cancelled) log.warn({ count: cancelled }, 'stale orders auto-cancelled');
  return cancelled;
}
