// The one way to tell subscribers that an order changed (status, rider assigned or released).
// Every change sends the new status and a fresh ETA together, so no code path can forget the ETA.
import type { OrderRow } from '../orders/service.js';
import { pool } from '../db/pool.js';
import { publish } from './publish.js';
import { snapshot } from './snapshot.js';

export async function notifyOrderChanged(o: OrderRow): Promise<void> {
  await publish(o.id, { type: 'status', status: o.status, rider_id: o.rider_id, at: new Date().toISOString() });
  const { eta } = await snapshot(o);
  if (eta) await publish(o.id, { type: 'eta', ...eta });
}

/**
 * A rider just went offline while carrying picked-up orders: their customers' streams get an eta event with no time,
 * so a live screen does not keep showing the last ETA (found by the black-box breaker). The next ping brings it back.
 */
export async function notifyRidersOffline(riderIds: string[]): Promise<number> {
  if (!riderIds.length) return 0;
  const r = await pool.query<{ id: string }>(`SELECT id FROM orders WHERE rider_id = ANY($1) AND status = 'PICKED_UP'`, [riderIds]);
  const at = new Date().toISOString();
  for (const { id } of r.rows) await publish(id, { type: 'eta', eta_seconds: null, eta_at: null, leg: 'rider_offline', at });
  return r.rowCount ?? 0;
}
