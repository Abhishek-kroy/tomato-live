// The one way to tell subscribers that an order changed (status, rider assigned or released).
// Every change sends the new status and a fresh ETA together, so no code path can forget the ETA.
import type { OrderRow } from '../orders/service.js';
import { publish } from './publish.js';
import { snapshot } from './snapshot.js';

export async function notifyOrderChanged(o: OrderRow): Promise<void> {
  await publish(o.id, { type: 'status', status: o.status, rider_id: o.rider_id, at: new Date().toISOString() });
  const { eta } = await snapshot(o);
  if (eta) await publish(o.id, { type: 'eta', ...eta });
}
