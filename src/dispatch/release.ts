// Releases orders whose assigned rider went offline before pickup, so they go back to dispatch.
// Same rule as an unanswered offer: until the food is picked up, the order is not tied to one rider
// (FoodMatch keeps an assigned order open to reassignment until pickup). After pickup the food is with
// the rider, so nothing is released; the delay classifier reports RIDER_OFFLINE and ops can cancel.
import { config } from '../config.js';
import { pool, withTx } from '../db/pool.js';
import { redis } from '../redis.js';
import { riderOrdersKey } from '../locations/store.js';
import { logEvent, releaseRider, type OrderRow } from '../orders/service.js';
import { notifyOrderChanged } from '../tracking/notify.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('dispatch');
const startedAt = Date.now();

export async function releaseOfflineRiders(now = Date.now()): Promise<number> {
  // Redis keeps no data across a restart, so right after one every rider looks offline.
  // Give riders one offline window to ping again before judging them.
  if (now - startedAt < config.RIDER_RELEASE_GRACE_SEC * 1000) return 0;

  const r = await pool.query<{ id: string; rider_id: string }>(
    `SELECT id, rider_id FROM orders WHERE status = 'READY' AND rider_id IS NOT NULL ORDER BY assigned_at LIMIT 1000`,
  );
  if (!r.rowCount) return 0;
  const seen = await redis.zmscore('riders:lastseen', ...r.rows.map((o) => o.rider_id));
  const cutoff = now - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  const gone = r.rows.filter((_, i) => seen[i] === null || Number(seen[i]) < cutoff);

  let released = 0;
  for (const { id, rider_id } of gone) {
    // Lock order: order -> offer -> rider, the same as a status change and an accept.
    const order = await withTx(async (c) => {
      const u = await c.query<OrderRow>(
        `UPDATE orders SET rider_id = NULL, assigned_at = NULL, updated_at = now()
          WHERE id = $1 AND status = 'READY' AND rider_id = $2 RETURNING *`,
        [id, rider_id],
      );
      if (!u.rowCount) return null; // picked up or cancelled meanwhile
      // CANCELLED also keeps this rider off the order for OFFER_RETRY_AFTER_SEC.
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND rider_id = $2 AND status = 'ACCEPTED'`, [id, rider_id]);
      await releaseRider(c, rider_id);
      await logEvent(c, id, 'rider_released', { actorRole: 'system', data: { rider_id, reason: 'rider offline' } });
      return u.rows[0];
    });
    if (!order) continue;
    released++;
    await redis.srem(riderOrdersKey(rider_id), id);
    await notifyOrderChanged(order);
    log.warn({ order_id: id, rider_id, offline_after_sec: config.RIDER_OFFLINE_AFTER_SEC }, 'assigned rider went offline before pickup; order released for dispatch');
  }
  return released;
}
