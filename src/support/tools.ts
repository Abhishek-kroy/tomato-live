// Tools the model may call. Every answer about an order must come from these, which read real data
// and only return orders the asking user is allowed to see.
import type { Actor } from '../auth.js';
import { pool } from '../db/pool.js';
import { canView, findOrder, type OrderRow } from '../orders/service.js';
import { snapshot } from '../tracking/snapshot.js';
import { getLocation } from '../locations/store.js';
import { haversineKm } from '../geo.js';
import { classifyDelay, type Delay } from './delay.js';

export const TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description: 'Current status, rider id, ETA and key timestamps of one order.',
    parametersJsonSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_rider_location',
    description: "The assigned rider's latest location and distance to the restaurant and to the customer.",
    parametersJsonSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'get_delay_reason',
    description: 'Whether the order is delayed and the classified reason.',
    parametersJsonSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
  {
    name: 'list_recent_orders',
    description: "The asking customer's most recent orders (id, status, created_at).",
    parametersJsonSchema: { type: 'object', properties: {} },
  },
];

async function visibleOrder(actor: Actor, id: unknown): Promise<OrderRow | null> {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  const o = await findOrder(pool, id);
  return o && canView(actor, o) ? o : null;
}

export async function delayFor(o: OrderRow): Promise<Delay> {
  const prep = await pool.query<{ prep_time_sec: number }>('SELECT prep_time_sec FROM restaurants WHERE id = $1', [o.restaurant_id]);
  return classifyDelay({
    status: o.status,
    paid: o.paid,
    rider_id: o.rider_id,
    created_at: o.created_at,
    accepted_at: o.accepted_at,
    ready_at: o.ready_at,
    picked_up_at: o.picked_up_at,
    prep_time_sec: prep.rows[0]?.prep_time_sec ?? 0,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    riderAt: o.rider_id ? await getLocation(o.rider_id) : null,
  });
}

export async function runTool(actor: Actor, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (name === 'list_recent_orders') {
    const r = await pool.query('SELECT id, status, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 5', [actor.id]);
    return { orders: r.rows };
  }
  const o = await visibleOrder(actor, args.order_id);
  if (!o) return { error: 'ORDER_NOT_FOUND' };

  if (name === 'get_order_status') {
    const s = await snapshot(o);
    return { order_id: o.id, status: o.status, paid: o.paid, rider_id: o.rider_id, eta: s.eta, created_at: o.created_at, ready_at: o.ready_at, picked_up_at: o.picked_up_at, delivered_at: o.delivered_at };
  }
  if (name === 'get_rider_location') {
    if (!o.rider_id) return { rider_assigned: false };
    const at = await getLocation(o.rider_id);
    if (!at) return { rider_assigned: true, location_known: false };
    return {
      rider_assigned: true,
      location: at,
      km_to_restaurant: Number(haversineKm(at, { lat: o.pickup_lat, lng: o.pickup_lng }).toFixed(2)),
      km_to_customer: Number(haversineKm(at, { lat: o.dropoff_lat, lng: o.dropoff_lng }).toFixed(2)),
    };
  }
  if (name === 'get_delay_reason') return { order_id: o.id, status: o.status, ...(await delayFor(o)) };
  return { error: 'UNKNOWN_TOOL' };
}
