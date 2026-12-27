// One dispatch tick (rolling-horizon batched matching, after Reyes et al. 2018 and FoodMatch 2021):
//   1. expire offers older than OFFER_TTL_SEC, so those orders go back into the pool
//   2. load READY orders that have no rider and no live offer
//   3. sequential batching: add an order to a rider who already holds an unpicked order it can share a trip with
//   4. group the rest into batches (same pickup area, same direction)
//   5. find candidate riders near each batch (wider radius in surge areas)
//   6. solve a min-cost assignment of batches to riders (Hungarian algorithm)
//   7. write one offer per order; partial unique indexes reject any offer that would double-book
// Correctness never depends on this file: the accept transaction in offers.ts enforces the invariants.
import { randomUUID } from 'node:crypto';
import { latLngToCell } from 'h3-js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { redis } from '../redis.js';
import { angleBetweenDeg, bearingDeg, haversineKm, type Point } from '../geo.js';
import { getLocations, nearbyRiders, type NearbyRider } from '../locations/store.js';
import { travelSec } from '../tracking/eta.js';
import { hungarian, INFEASIBLE } from './hungarian.js';
import { moduleLogger } from '../logger.js';
import { cancelStaleOrders, releaseOfflineRiders } from './release.js';

const log = moduleLogger('dispatch');

type ReadyOrder = { id: string; pickup: Point; dropoff: Point; readyAt: Date; triedRiders: Set<string> };
type Batch = { orders: ReadyOrder[]; pickup: Point; surge: boolean };
type RiderSlot = { riderId: string; freeSlots: number };

const MAX_ORDERS_PER_TICK = 1000;

export type TickResult = { expired: number; released: number; autoCancelled: number; pending: number; offered: number };

export async function runDispatchTick(): Promise<TickResult> {
  const expired = await pool.query(
    `UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE status = 'PENDING' AND expires_at <= now()`,
  );

  const released = await releaseOfflineRiders();
  const autoCancelled = await cancelStaleOrders();

  const all = await loadDispatchableOrders();
  if (all.length === 0) return { expired: expired.rowCount ?? 0, released, autoCancelled, pending: 0, offered: 0 };

  let offered = 0;
  let orders = all;
  if (config.BATCHING_ENABLED) {
    const seq = await addToOpenBatches(all);
    offered += seq.offered;
    orders = all.filter((o) => !seq.attached.has(o.id));
  }

  const batches = config.BATCHING_ENABLED ? makeBatches(orders) : orders.map((o) => ({ orders: [o], pickup: o.pickup, surge: false }));
  const candidates = await findCandidates(batches);
  const slots = await loadRiderSlots([...new Set([...candidates.values()].flat().map((c) => c.riderId))]);
  // Keep the nearest DISPATCH_MAX_CANDIDATES riders with a free slot, so full riders nearby can't crowd out free ones.
  for (const [b, riders] of candidates) {
    candidates.set(b, riders.filter((r) => (slots.get(r.riderId)?.freeSlots ?? 0) > 0).slice(0, config.DISPATCH_MAX_CANDIDATES));
  }

  for (const group of partition(batches)) {
    offered += await assignGroup(group, candidates, slots);
  }
  return { expired: expired.rowCount ?? 0, released, autoCancelled, pending: all.length, offered };
}

async function loadDispatchableOrders(): Promise<ReadyOrder[]> {
  const r = await pool.query<{ id: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; ready_at: Date; tried: string[] }>(
    `SELECT o.id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.ready_at,
            COALESCE(array_agg(f.rider_id) FILTER (WHERE f.rider_id IS NOT NULL), '{}') AS tried
       FROM orders o
       -- Riders left out: one who let an offer expire, for OFFER_RETRY_AFTER_SEC; one released from this order
       -- (offline or no pickup in time; its offer is CANCELLED), for good, so no rider can hold it again and again.
       LEFT JOIN offers f ON f.order_id = o.id
                         AND (f.status = 'CANCELLED' OR (f.status = 'EXPIRED' AND f.expires_at > now() - make_interval(secs => $2)))
      WHERE o.status = 'READY' AND o.rider_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM offers p WHERE p.order_id = o.id AND p.status = 'PENDING')
      GROUP BY o.id
      ORDER BY o.ready_at
      LIMIT $1`,
    [MAX_ORDERS_PER_TICK, config.OFFER_RETRY_AFTER_SEC],
  );
  return r.rows.map((o) => ({
    id: o.id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    readyAt: o.ready_at,
    triedRiders: new Set(o.tried),
  }));
}

type Leg = { pickup: Point; dropoff: Point; readyAt: Date };

/** Two orders can share one trip: pickups close, ready close in time, drop-offs in a similar direction. */
function canShareTrip(a: Leg, b: Leg): boolean {
  const closePickup = haversineKm(a.pickup, b.pickup) <= config.BATCH_MAX_PICKUP_KM;
  const closeInTime = Math.abs(a.readyAt.getTime() - b.readyAt.getTime()) <= config.BATCH_WINDOW_SEC * 1000;
  const sameWay = angleBetweenDeg(bearingDeg(a.pickup, a.dropoff), bearingDeg(b.pickup, b.dropoff)) <= config.BATCH_MAX_ANGLE_DEG;
  return closePickup && closeInTime && sameWay;
}

type OpenLeg = Leg & { offerId: string; batchId: string | null };

/**
 * Sequential batching. An order that turns READY a little after another one from the same place would never meet
 * it in one tick, because the first is offered within about a second. So, as Uber Eats offers batches to a courier
 * "one after another" and FoodMatch keeps an assigned order open to change until pickup, a new order is offered to
 * a rider who already holds an unpicked order (pending offer, or accepted and not picked up) it can share a trip
 * with, if the rider has a free slot and is under BATCH_MAX_SIZE. Both offers get the same batch_id.
 * The accept transaction still enforces capacity, so this can't overbook a rider.
 */
async function addToOpenBatches(orders: ReadyOrder[]): Promise<{ attached: Set<string>; offered: number }> {
  const attached = new Set<string>();
  const r = await pool.query<{ offer_id: string; rider_id: string; batch_id: string | null; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; ready_at: Date }>(
    `SELECT f.id AS offer_id, f.rider_id, f.batch_id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.ready_at
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE o.status = 'READY' AND (f.status = 'PENDING' OR (f.status = 'ACCEPTED' AND o.rider_id = f.rider_id))`,
  );
  if (!r.rowCount) return { attached, offered: 0 };

  const legs = new Map<string, OpenLeg[]>();
  for (const row of r.rows) {
    const leg = { offerId: row.offer_id, batchId: row.batch_id, pickup: { lat: row.pickup_lat, lng: row.pickup_lng }, dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng }, readyAt: row.ready_at };
    legs.set(row.rider_id, [...(legs.get(row.rider_id) ?? []), leg]);
  }
  const riderIds = [...legs.keys()];
  const slots = await loadRiderSlots(riderIds);
  const seen = await redis.zmscore('riders:lastseen', ...riderIds);
  const cutoff = Date.now() - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  const online = new Set(riderIds.filter((_, i) => seen[i] !== null && Number(seen[i]) >= cutoff));
  const positions = new Map<string, Point | null>();
  (await getLocations(riderIds)).forEach((p, i) => positions.set(riderIds[i], p));

  let offered = 0;
  for (const order of orders) {
    let best: { riderId: string; km: number } | null = null;
    for (const [riderId, held] of legs) {
      if (!online.has(riderId) || order.triedRiders.has(riderId)) continue;
      if (held.length >= config.BATCH_MAX_SIZE || (slots.get(riderId)?.freeSlots ?? 0) <= 0) continue;
      if (!held.every((leg) => canShareTrip(leg, order))) continue;
      // The rider must be within the normal dispatch radius of this pickup now, not only hold an order from there
      // (found by the black-box breaker: a rider 100 km away got the second order while a free rider was 55 m away).
      const at = positions.get(riderId);
      if (!at || haversineKm(at, order.pickup) > config.DISPATCH_RADIUS_KM) continue;
      const km = haversineKm(held[0].pickup, order.pickup);
      if (!best || km < best.km) best = { riderId, km };
    }
    if (!best) continue;

    const held = legs.get(best.riderId)!;
    const batchId = held[0].batchId ?? randomUUID();
    if (!held[0].batchId) {
      await pool.query('UPDATE offers SET batch_id = $1 WHERE id = ANY($2) AND batch_id IS NULL', [batchId, held.map((l) => l.offerId)]);
      held.forEach((l) => (l.batchId = batchId));
    }
    // ON CONFLICT: the partial unique index allows one PENDING offer per order.
    const ins = await pool.query<{ id: string }>(
      `INSERT INTO offers (order_id, rider_id, batch_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', now() + make_interval(secs => $4))
       ON CONFLICT DO NOTHING RETURNING id`,
      [order.id, best.riderId, batchId, config.OFFER_TTL_SEC],
    );
    if (!ins.rowCount) continue;
    offered++;
    attached.add(order.id);
    held.push({ offerId: ins.rows[0].id, batchId, pickup: order.pickup, dropoff: order.dropoff, readyAt: order.readyAt });
    slots.get(best.riderId)!.freeSlots -= 1;
    log.info({ rider_id: best.riderId, order_id: order.id, batch_id: batchId, batch_size: held.length, ttl_sec: config.OFFER_TTL_SEC }, 'order added to rider\'s open batch');
  }
  return { attached, offered };
}

/** Greedy pairing (FoodMatch-style): close pickups, ready close in time, drop-offs in a similar direction. */
export function makeBatches(orders: ReadyOrder[]): Batch[] {
  const used = new Set<string>();
  const batches: Batch[] = [];
  for (const first of orders) {
    if (used.has(first.id)) continue;
    used.add(first.id);
    const batch: ReadyOrder[] = [first];
    for (const other of orders) {
      if (batch.length >= config.BATCH_MAX_SIZE) break;
      if (used.has(other.id)) continue;
      if (canShareTrip(first, other)) {
        batch.push(other);
        used.add(other.id);
      }
    }
    batches.push({ orders: batch, pickup: first.pickup, surge: false });
  }
  return batches;
}

/** One batch whose rider search fails (e.g. a pickup Redis can't index) gets no riders this tick; the rest still dispatch. */
async function nearbyOrNone(b: Batch, radiusKm: number): Promise<NearbyRider[]> {
  try {
    return await nearbyRiders(b.pickup, radiusKm);
  } catch (err) {
    log.warn({ order_ids: b.orders.map((o) => o.id), pickup: b.pickup, err: (err as Error).message }, 'rider search failed for batch, skipped this tick');
    return [];
  }
}

/** Candidate riders per batch. In surge cells (demand/supply above the threshold) the radius widens. */
async function findCandidates(batches: Batch[]): Promise<Map<Batch, NearbyRider[]>> {
  const out = new Map<Batch, NearbyRider[]>();
  for (const b of batches) out.set(b, await nearbyOrNone(b, config.DISPATCH_RADIUS_KM));

  if (config.SURGE_ENABLED) {
    const demand = new Map<string, number>();
    const supply = new Map<string, Set<string>>();
    for (const [b, riders] of out) {
      const cell = latLngToCell(b.pickup.lat, b.pickup.lng, config.SURGE_H3_RES);
      demand.set(cell, (demand.get(cell) ?? 0) + b.orders.length);
      const s = supply.get(cell) ?? new Set<string>();
      riders.forEach((r) => s.add(r.riderId));
      supply.set(cell, s);
    }
    for (const b of batches) {
      const cell = latLngToCell(b.pickup.lat, b.pickup.lng, config.SURGE_H3_RES);
      const ratio = (demand.get(cell) ?? 0) / Math.max(1, supply.get(cell)?.size ?? 0);
      if (ratio > config.SURGE_RATIO_THRESHOLD) {
        b.surge = true;
        out.set(b, await nearbyOrNone(b, config.DISPATCH_RADIUS_KM * config.SURGE_RADIUS_MULTIPLIER));
      }
    }
  }

  // Drop riders whose last ping is too old (the sweeper may not have run yet).
  const allIds = [...new Set([...out.values()].flat().map((r) => r.riderId))];
  const seen = allIds.length ? await redis.zmscore('riders:lastseen', ...allIds) : [];
  const cutoff = Date.now() - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  const online = new Set(allIds.filter((_, i) => seen[i] !== null && Number(seen[i]) >= cutoff));
  for (const [b, riders] of out) out.set(b, riders.filter((r) => online.has(r.riderId)));
  return out;
}

/** Free slots = capacity − accepted orders − pending offers. */
async function loadRiderSlots(riderIds: string[]): Promise<Map<string, RiderSlot>> {
  const slots = new Map<string, RiderSlot>();
  if (!riderIds.length) return slots;
  const r = await pool.query<{ id: string; free: number }>(
    `SELECT r.id, r.capacity - r.active_orders -
            (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')::int AS free
       FROM riders r WHERE r.id = ANY($1)`,
    [riderIds],
  );
  for (const row of r.rows) slots.set(row.id, { riderId: row.id, freeSlots: row.free });
  return slots;
}

/** Splits batches by H3 cell when DISPATCH_PARTITION_H3_RES > 0 (smaller matrices); else one group. */
function partition(batches: Batch[]): Batch[][] {
  if (config.DISPATCH_PARTITION_H3_RES === 0) return [batches];
  const groups = new Map<string, Batch[]>();
  for (const b of batches) {
    const cell = latLngToCell(b.pickup.lat, b.pickup.lng, config.DISPATCH_PARTITION_H3_RES);
    groups.set(cell, [...(groups.get(cell) ?? []), b]);
  }
  return [...groups.values()];
}

async function assignGroup(batches: Batch[], candidates: Map<Batch, NearbyRider[]>, slots: Map<string, RiderSlot>): Promise<number> {
  const riderIds = [...new Set(batches.flatMap((b) => candidates.get(b)!.map((c) => c.riderId)))].filter(
    (id) => (slots.get(id)?.freeSlots ?? 0) > 0,
  );
  if (!riderIds.length) return 0;

  // cost[batch][rider] = seconds for the rider to reach the pickup; INFEASIBLE when not allowed.
  const cost = batches.map((b) => {
    const near = new Map(candidates.get(b)!.map((c) => [c.riderId, c]));
    return riderIds.map((id) => {
      const c = near.get(id);
      const tried = b.orders.some((o) => o.triedRiders.has(id));
      const fits = (slots.get(id)?.freeSlots ?? 0) >= b.orders.length;
      return c && !tried && fits ? travelSec(c.location, b.pickup) : INFEASIBLE;
    });
  });

  const assignment = hungarian(cost);
  let offered = 0;
  const leftover: Batch[] = [];
  for (let i = 0; i < batches.length; i++) {
    const j = assignment[i];
    if (j < 0) {
      leftover.push(batches[i]);
      continue;
    }
    const riderId = riderIds[j];
    offered += await createOffers(batches[i], riderId);
    slots.get(riderId)!.freeSlots -= batches[i].orders.length;
  }

  // A batch nobody could take (e.g. every rider has one slot left) is split into single orders and solved again.
  const singles = leftover.filter((b) => b.orders.length > 1).flatMap((b) => b.orders.map((o) => ({ orders: [o], pickup: o.pickup, surge: b.surge })));
  if (singles.length) {
    for (const s of singles) candidates.set(s, candidates.get(leftover.find((b) => b.orders.includes(s.orders[0]))!)!);
    offered += await assignGroup(singles, candidates, slots);
  }
  return offered;
}

async function createOffers(batch: Batch, riderId: string): Promise<number> {
  const batchId = batch.orders.length > 1 ? randomUUID() : null;
  let created = 0;
  for (const o of batch.orders) {
    // ON CONFLICT: the partial unique index allows one PENDING offer per order, so a racing tick can't double-offer.
    const r = await pool.query(
      `INSERT INTO offers (order_id, rider_id, batch_id, surge, status, expires_at)
       VALUES ($1, $2, $3, $4, 'PENDING', now() + make_interval(secs => $5))
       ON CONFLICT DO NOTHING`,
      [o.id, riderId, batchId, batch.surge, config.OFFER_TTL_SEC],
    );
    created += r.rowCount ?? 0;
  }
  log.info({ rider_id: riderId, order_ids: batch.orders.map((o) => o.id), batch_id: batchId, surge: batch.surge, ttl_sec: config.OFFER_TTL_SEC }, 'offer sent to rider');
  return created;
}
