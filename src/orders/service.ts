import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Actor } from '../auth.js';
import { AppError, conflict, forbidden, notFound } from '../errors.js';
import { pool, withTx, type Db } from '../db/pool.js';
import { addToOutbox } from '../outbox/outbox.js';
import { redis } from '../redis.js';
import { riderOrdersKey } from '../locations/store.js';
import { haversineKm, type Point } from '../geo.js';
import { config } from '../config.js';
import { notifyOrderChanged } from '../tracking/notify.js';
import { learnResidual, travelSec } from '../tracking/eta.js';
import { findTransition, STATUS_TIMESTAMP, TRANSITIONS, type Status } from './stateMachine.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('orders');

export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: Status;
  items: Array<{ name: string; quantity: number; price: number }>;
  total: number;
  paid: boolean;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  cancel_reason: string | null;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
};

export function toOrderJson(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    paid: o.paid,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    cancel_reason: o.cancel_reason,
    timestamps: {
      created_at: o.created_at,
      paid_at: o.paid_at,
      accepted_at: o.accepted_at,
      ready_at: o.ready_at,
      assigned_at: o.assigned_at,
      picked_up_at: o.picked_up_at,
      delivered_at: o.delivered_at,
      cancelled_at: o.cancelled_at,
    },
  };
}

export async function findOrder(db: Db, id: string, lock = false): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  return r.rows[0] ?? null;
}

/** Who may read an order: its customer, its restaurant, its assigned rider, and admins. */
export function canView(actor: Actor, o: OrderRow): boolean {
  return (
    actor.role === 'admin' ||
    (actor.role === 'customer' && o.customer_id === actor.id) ||
    (actor.role === 'restaurant' && o.restaurant_id === actor.id) ||
    (actor.role === 'rider' && o.rider_id === actor.id)
  );
}

export async function getOrderFor(actor: Actor, id: string): Promise<OrderRow> {
  const o = await findOrder(pool, id);
  if (!o || !canView(actor, o)) throw notFound('Order'); // 404, not 403: don't reveal other people's orders
  return o;
}

export async function logEvent(db: Db, orderId: string, type: string, e: Record<string, unknown> = {}) {
  await db.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orderId, type, e.from ?? null, e.to ?? null, e.actorRole ?? null, e.actorId ?? null, e.data ?? null],
  );
}

// ---------- Creation (idempotent) ----------

export type NewOrder = {
  restaurant_id: string;
  items: Array<{ name: string; quantity: number; price: number }>;
  total?: number;
  dropoff?: Point;
};

const hashRequest = (body: NewOrder) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

/**
 * Creates an order. The Idempotency-Key is required: a retry with the same key and body returns the
 * original order; the same key with a different body is a 409. Concurrent retries are safe:
 * the second INSERT into idempotency_keys waits on the primary key until the first commits.
 */
export async function createOrder(actor: Actor, body: NewOrder, idempotencyKey: string) {
  return withTx(async (c) => {
    const requestHash = hashRequest(body);
    // An expired key is forgotten even if the reaper has not run yet, so expiry is exact.
    await c.query(
      `DELETE FROM idempotency_keys WHERE customer_id = $1 AND key = $2 AND created_at < now() - make_interval(hours => $3)`,
      [actor.id, idempotencyKey, config.IDEMPOTENCY_TTL_HOURS],
    );
    const ins = await c.query(
      `INSERT INTO idempotency_keys (customer_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (customer_id, key) DO NOTHING`,
      [actor.id, idempotencyKey, requestHash],
    );
    if (ins.rowCount === 0) {
      const prev = await c.query<{ request_hash: string; order_id: string }>(
        'SELECT request_hash, order_id FROM idempotency_keys WHERE customer_id = $1 AND key = $2',
        [actor.id, idempotencyKey],
      );
      if (prev.rows[0].request_hash !== requestHash) {
        throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
      }
      const existing = await findOrder(c, prev.rows[0].order_id);
      log.info({ order_id: existing!.id, customer_id: actor.id }, 'order create replayed (same Idempotency-Key)');
      return { order: existing!, replayed: true };
    }

    const rest = await c.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants WHERE id = $1', [body.restaurant_id]);
    if (!rest.rowCount) throw notFound('Restaurant');

    let dropoff = body.dropoff;
    if (!dropoff) {
      const me = await c.query<{ lat: number | null; lng: number | null }>('SELECT lat, lng FROM users WHERE id = $1', [actor.id]);
      if (me.rows[0]?.lat == null) throw new AppError(400, 'VALIDATION_ERROR', 'Order needs a delivery location (delivery.lat, delivery.lng)');
      dropoff = { lat: me.rows[0].lat, lng: me.rows[0].lng! };
    }
    // A delivery no rider could make would tie up a rider for nothing (found by the black-box breaker: 9,000 km).
    const km = haversineKm(rest.rows[0], dropoff);
    if (km > config.MAX_DELIVERY_KM) {
      throw new AppError(400, 'VALIDATION_ERROR', `Delivery location is ${Math.round(km)} km from the restaurant; the limit is ${config.MAX_DELIVERY_KM} km`);
    }

    const itemsTotal = body.items.reduce((s, i) => s + i.price * i.quantity, 0);
    const total = Math.round((body.total ?? itemsTotal) * 100) / 100;

    const r = await c.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, status, items, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng)
       VALUES ($1, $2, 'PLACED', $3, $4, $5, $6, $7, $8) RETURNING *`,
      [actor.id, body.restaurant_id, JSON.stringify(body.items), total, rest.rows[0].lat, rest.rows[0].lng, dropoff.lat, dropoff.lng],
    );
    const order = r.rows[0];
    await c.query('UPDATE idempotency_keys SET order_id = $1 WHERE customer_id = $2 AND key = $3', [order.id, actor.id, idempotencyKey]);
    await logEvent(c, order.id, 'created', { to: 'PLACED', actorRole: actor.role, actorId: actor.id });
    log.info({ order_id: order.id, customer_id: actor.id, restaurant_id: body.restaurant_id, total, items: body.items.length }, 'order created');
    return { order, replayed: false };
  });
}

/** Deletes idempotency keys older than IDEMPOTENCY_TTL_HOURS, so the table doesn't grow forever. Returns how many. */
export async function reapIdempotencyKeys(): Promise<number> {
  const r = await pool.query(`DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(hours => $1)`, [config.IDEMPOTENCY_TTL_HOURS]);
  return r.rowCount ?? 0;
}

export function startIdempotencyReaper(): () => Promise<void> {
  const timer = setInterval(() => {
    reapIdempotencyKeys()
      .then((n) => n && log.info({ count: n }, 'expired idempotency keys deleted'))
      .catch((err) => log.error({ err: (err as Error).message }, 'idempotency key reaper failed'));
  }, config.IDEMPOTENCY_REAP_MS);
  return async () => clearInterval(timer);
}

// ---------- Status changes ----------

/** Releases a rider's slot for an order (on delivery, cancellation or an offline release). Runs inside the caller's transaction. */
export async function releaseRider(c: pg.PoolClient, riderId: string) {
  await c.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0', [riderId]);
}

export async function changeStatus(actor: Actor, orderId: string, to: Status, reason?: string): Promise<OrderRow> {
  const updated = await withTx(async (c) => {
    const o = await findOrder(c, orderId, true);
    if (!o || !canView(actor, o)) throw notFound('Order');

    // A role that may never set this status gets 403 whatever the current status is; otherwise an
    // impossible move is 409 and a move this role may not make from here is 403.
    if (!TRANSITIONS.some((x) => x.to === to && x.roles.includes(actor.role))) {
      throw forbidden(`Role ${actor.role} cannot move an order to ${to}`);
    }
    const t = findTransition(o.status, to);
    if (!t) {
      throw conflict('INVALID_TRANSITION', `Cannot move an order from ${o.status} to ${to}`, { from: o.status, to });
    }
    if (!t.roles.includes(actor.role)) {
      throw forbidden(`Role ${actor.role} cannot move an order from ${o.status} to ${to}`);
    }
    if (o.status === 'READY' && to === 'CANCELLED' && o.rider_id && actor.role !== 'admin') {
      throw conflict('RIDER_ASSIGNED', 'A rider is on the way to collect this order; contact support to cancel it');
    }
    if (to === 'ACCEPTED' && !o.paid) {
      throw conflict('PAYMENT_REQUIRED', 'The restaurant can accept the order only after payment succeeds');
    }
    if ((to === 'PICKED_UP' || to === 'DELIVERED') && actor.role === 'rider' && o.rider_id !== actor.id) {
      throw forbidden('Only the assigned rider can do this');
    }
    if (to === 'PICKED_UP' && !o.rider_id) {
      throw conflict('NO_RIDER_ASSIGNED', 'The order has no rider yet');
    }

    // Guarded update: if another request changed the status since we read it, this matches 0 rows.
    const r = await c.query<OrderRow>(
      `UPDATE orders SET status = $1, ${STATUS_TIMESTAMP[to]} = now(), updated_at = now(),
              cancel_reason = COALESCE($3, cancel_reason)
       WHERE id = $2 AND status = $4 RETURNING *`,
      [to, orderId, to === 'CANCELLED' ? (reason ?? 'cancelled') : null, o.status],
    );
    if (!r.rowCount) throw conflict('INVALID_TRANSITION', 'The order changed while you were updating it; reload and retry');

    if (to === 'READY') await addToOutbox(c, 'order.ready', { order_id: orderId });
    if (to === 'DELIVERED' && o.rider_id) await releaseRider(c, o.rider_id);
    if (to === 'CANCELLED') {
      await c.query(`UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'`, [orderId]);
      if (o.rider_id) await releaseRider(c, o.rider_id);
    }
    await logEvent(c, orderId, 'status', { from: o.status, to, actorRole: actor.role, actorId: actor.id, data: reason ? { reason } : null });
    return r.rows[0];
  });

  // After commit: side effects outside the database.
  if ((to === 'DELIVERED' || to === 'CANCELLED') && updated.rider_id) {
    await redis.srem(riderOrdersKey(updated.rider_id), orderId);
  }
  if (to === 'DELIVERED' && updated.picked_up_at && updated.delivered_at) {
    // Teach the ETA model how far off the physics estimate was for this drop-off area.
    const dropoff = { lat: updated.dropoff_lat, lng: updated.dropoff_lng };
    const predicted = travelSec({ lat: updated.pickup_lat, lng: updated.pickup_lng }, dropoff);
    const actual = (updated.delivered_at.getTime() - updated.picked_up_at.getTime()) / 1000;
    await learnResidual(dropoff, predicted, actual);
    log.debug({ order_id: orderId, predicted_sec: Math.round(predicted), actual_sec: Math.round(actual) }, 'eta model updated from delivery');
  }
  // A status change changes the ETA (e.g. READY ends the prep wait), so a fresh one goes out with it.
  await notifyOrderChanged(updated);
  log.info({ order_id: orderId, to, by_role: actor.role, by_id: actor.id, rider_id: updated.rider_id, reason }, 'order status changed');
  return updated;
}
