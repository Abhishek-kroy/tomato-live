// One dispatch tick (rolling-horizon batched matching, after Reyes et al. 2018 and FoodMatch 2021):
//   1. expire offers older than OFFER_TTL_SEC, so those orders go back into the pool
//   2. load READY orders that have no rider and no live offer
//   3. group orders into batches (same pickup area, same direction)
//   4. find candidate riders near each batch (wider radius in surge areas)
//   5. solve a min-cost assignment of batches to riders (Hungarian algorithm)
//   6. write one offer per order; partial unique indexes reject any offer that would double-book
// Correctness never depends on this file: the accept transaction in offers.ts enforces the invariants.
import { randomUUID } from 'node:crypto';
import { latLngToCell } from 'h3-js';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { redis } from '../redis.js';
import { angleBetweenDeg, bearingDeg, haversineKm, type Point } from '../geo.js';
import { nearbyRiders, type NearbyRider } from '../locations/store.js';
import { travelSec } from '../tracking/eta.js';
import { hungarian, INFEASIBLE } from './hungarian.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('dispatch');

type ReadyOrder = { id: string; pickup: Point; dropoff: Point; readyAt: Date; triedRiders: Set<string> };
type Batch = { orders: ReadyOrder[]; pickup: Point; surge: boolean };
type RiderSlot = { riderId: string; freeSlots: number };

const MAX_ORDERS_PER_TICK = 1000;

export type TickResult = { expired: number; pending: number; offered: number };

export async function runDispatchTick(): Promise<TickResult> {
  const expired = await pool.query(
    `UPDATE offers SET status = 'EXPIRED', responded_at = now() WHERE status = 'PENDING' AND expires_at <= now()`,
  );

  const orders = await loadDispatchableOrders();
  if (orders.length === 0) return { expired: expired.rowCount ?? 0, pending: 0, offered: 0 };

  const batches = config.BATCHING_ENABLED ? makeBatches(orders) : orders.map((o) => ({ orders: [o], pickup: o.pickup, surge: false }));
  const candidates = await findCandidates(batches);
  const slots = await loadRiderSlots([...new Set([...candidates.values()].flat().map((c) => c.riderId))]);
  // Keep the nearest DISPATCH_MAX_CANDIDATES riders with a free slot, so full riders nearby can't crowd out free ones.
  for (const [b, riders] of candidates) {
    candidates.set(b, riders.filter((r) => (slots.get(r.riderId)?.freeSlots ?? 0) > 0).slice(0, config.DISPATCH_MAX_CANDIDATES));
  }

  let offered = 0;
  for (const group of partition(batches)) {
    offered += await assignGroup(group, candidates, slots);
  }
  return { expired: expired.rowCount ?? 0, pending: orders.length, offered };
}

async function loadDispatchableOrders(): Promise<ReadyOrder[]> {
  const r = await pool.query<{ id: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; ready_at: Date; tried: string[] }>(
    `SELECT o.id, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.ready_at,
            COALESCE(array_agg(f.rider_id) FILTER (WHERE f.rider_id IS NOT NULL), '{}') AS tried
       FROM orders o
       LEFT JOIN offers f ON f.order_id = o.id AND f.status IN ('EXPIRED', 'CANCELLED')
                         AND f.expires_at > now() - make_interval(secs => $2)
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

/** Greedy pairing (FoodMatch-style): close pickups, ready close in time, drop-offs in a similar direction. */
export function makeBatches(orders: ReadyOrder[]): Batch[] {
  const used = new Set<string>();
  const batches: Batch[] = [];
  for (const first of orders) {
    if (used.has(first.id)) continue;
    used.add(first.id);
    const batch: ReadyOrder[] = [first];
    const heading = bearingDeg(first.pickup, first.dropoff);
    for (const other of orders) {
      if (batch.length >= config.BATCH_MAX_SIZE) break;
      if (used.has(other.id)) continue;
      const closePickup = haversineKm(first.pickup, other.pickup) <= config.BATCH_MAX_PICKUP_KM;
      const closeInTime = Math.abs(first.readyAt.getTime() - other.readyAt.getTime()) <= config.BATCH_WINDOW_SEC * 1000;
      const sameWay = angleBetweenDeg(heading, bearingDeg(other.pickup, other.dropoff)) <= config.BATCH_MAX_ANGLE_DEG;
      if (closePickup && closeInTime && sameWay) {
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
      `INSERT INTO offers (order_id, rider_id, batch_id, status, expires_at)
       VALUES ($1, $2, $3, 'PENDING', now() + make_interval(secs => $4))
       ON CONFLICT DO NOTHING`,
      [o.id, riderId, batchId, config.OFFER_TTL_SEC],
    );
    created += r.rowCount ?? 0;
  }
  log.info({ rider_id: riderId, order_ids: batch.orders.map((o) => o.id), batch_id: batchId, surge: batch.surge, ttl_sec: config.OFFER_TTL_SEC }, 'offer sent to rider');
  return created;
}
