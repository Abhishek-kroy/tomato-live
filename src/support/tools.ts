// Tools the model may call. Every answer about an order must come from these, which read real data
// and only return orders the asking user is allowed to see.
import type { Actor } from '../auth.js';
import { pool } from '../db/pool.js';
import { canView, findOrder, type OrderRow } from '../orders/service.js';
import { snapshot } from '../tracking/snapshot.js';
import { getLocation } from '../locations/store.js';
import { haversineKm } from '../geo.js';
import { classifyDelay, type Audience, type Delay } from './delay.js';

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

/** Plain words for each status. Given to the model with the status, and used by the template answer. */
export const STATUS_WORDS: Record<string, string> = {
  PLACED: 'placed and waiting for the restaurant',
  ACCEPTED: 'being prepared by the restaurant',
  READY: 'ready at the restaurant',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

const minutesSince = (d: Date | null) => (d ? Math.round((Date.now() - d.getTime()) / 60000) : null);

export async function delayFor(o: OrderRow, audience: Audience = 'customer'): Promise<Delay> {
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
  }, Date.now(), audience);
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
    // Durations in minutes, not UTC timestamps: a model shown "05:03Z" tells an Indian customer the wrong clock time.
    return {
      order_id: o.id,
      status: o.status,
      status_meaning: STATUS_WORDS[o.status],
      paid: o.paid,
      rider_assigned: !!o.rider_id,
      // false when an assigned rider has stopped sending locations: then there is no ETA to give.
      // Only for an open order: a closed order hides the rider's location, which must not read as "lost".
      rider_reachable: o.rider_id && o.status !== 'DELIVERED' && o.status !== 'CANCELLED' ? s.rider_location !== null : null,
      eta_minutes: s.eta && o.status !== 'DELIVERED' && o.status !== 'CANCELLED' ? Math.max(1, Math.round(s.eta.eta_seconds / 60)) : null,
      eta_leg: s.eta?.leg ?? null,
      minutes_since_placed: minutesSince(o.created_at),
      minutes_since_picked_up: minutesSince(o.picked_up_at),
    };
  }
  if (name === 'get_rider_location') {
    if (!o.rider_id) return { rider_assigned: false };
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') return { rider_assigned: false, order_closed: true };
    const at = await getLocation(o.rider_id);
    if (!at) return { rider_assigned: true, location_known: false };
    return {
      rider_assigned: true,
      location: at,
      km_to_restaurant: Number(haversineKm(at, { lat: o.pickup_lat, lng: o.pickup_lng }).toFixed(2)),
      km_to_customer: Number(haversineKm(at, { lat: o.dropoff_lat, lng: o.dropoff_lng }).toFixed(2)),
    };
  }
  if (name === 'get_delay_reason') return { order_id: o.id, status: o.status, status_meaning: STATUS_WORDS[o.status], ...(await delayFor(o)) };
  return { error: 'UNKNOWN_TOOL' };
}
