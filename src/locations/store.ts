// Rider locations live in Redis only (no Postgres write per ping):
//   riders:geo       GEO set   -> nearest-rider search (GEOSEARCH)
//   riders:lastseen  ZSET      -> score = last ping time (ms), for offline detection
//   rider:<id>:orders SET      -> orders the rider is carrying, to fan out tracking events
import { config } from '../config.js';
import type { Result } from 'ioredis';
import { redis } from '../redis.js';
import type { Point } from '../geo.js';
import { moduleLogger } from '../logger.js';

const GEO_KEY = 'riders:geo';
const SEEN_KEY = 'riders:lastseen';
export const riderOrdersKey = (riderId: string) => `rider:${riderId}:orders`;

export async function recordPing(riderId: string, p: Point, now = Date.now()): Promise<void> {
  await redis.multi().geoadd(GEO_KEY, p.lng, p.lat, riderId).zadd(SEEN_KEY, now, riderId).exec();
}

export async function getLocation(riderId: string): Promise<Point | null> {
  const [pos] = await redis.geopos(GEO_KEY, riderId);
  return pos ? { lng: Number(pos[0]), lat: Number(pos[1]) } : null;
}

/** Locations of many riders in one Redis call (null where a rider has none). */
export async function getLocations(riderIds: string[]): Promise<(Point | null)[]> {
  if (!riderIds.length) return [];
  const pos = await redis.geopos(GEO_KEY, ...riderIds);
  return pos.map((p) => (p ? { lng: Number(p[0]), lat: Number(p[1]) } : null));
}

export async function isOnline(riderId: string, now = Date.now()): Promise<boolean> {
  const seen = await redis.zscore(SEEN_KEY, riderId);
  return seen !== null && now - Number(seen) <= config.RIDER_OFFLINE_AFTER_SEC * 1000;
}

export type NearbyRider = { riderId: string; distanceKm: number; location: Point };

/**
 * Riders within radiusKm of p, nearest first; all of them unless count is given. Callers that need free riders
 * search without a count and filter: the nearest N may all be full. Per the Redis docs, GEOSEARCH without ANY
 * already does work for every match in the area, so dropping COUNT costs little more than the reply size.
 */
export async function nearbyRiders(p: Point, radiusKm: number, count?: number): Promise<NearbyRider[]> {
  const limit = count === undefined ? [] : ['COUNT', count];
  const rows = (await redis.geosearch(
    GEO_KEY, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', ...limit, 'WITHDIST', 'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;
  if (!rows.length) return [];
  // The sweep runs every few seconds; until it does, a rider silent past the offline limit is still in the GEO set.
  // Leave such riders out here too, so dispatch and ETAs never count a rider who has just gone offline.
  const seen = await redis.zmscore(SEEN_KEY, ...rows.map((r) => r[0]));
  const cutoff = Date.now() - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  return rows.filter((_, i) => seen[i] !== null && Number(seen[i]) >= cutoff).map(([riderId, dist, [lng, lat]]) => ({
    riderId,
    distanceKm: Number(dist),
    location: { lat: Number(lat), lng: Number(lng) },
  }));
}

// Find-and-remove in one Lua script: Redis runs a script atomically, so a rider who pings during
// the sweep can't be removed by mistake (a separate read then delete could). Key names come in KEYS,
// as the Redis docs require; a GEO set is a sorted set, so ZREM removes from it.
redis.defineCommand('sweepOfflineRiders', {
  numberOfKeys: 2,
  lua: `
    local stale = redis.call('ZRANGE', KEYS[1], '-inf', '(' .. ARGV[1], 'BYSCORE', 'LIMIT', 0, ARGV[2])
    if #stale > 0 then
      redis.call('ZREM', KEYS[1], unpack(stale))
      redis.call('ZREM', KEYS[2], unpack(stale))
    end
    return stale`,
});

declare module 'ioredis' {
  interface RedisCommander<Context> {
    sweepOfflineRiders(seenKey: string, geoKey: string, cutoffMs: number, limit: number): Result<string[], Context>;
  }
}

/** Removes riders silent for longer than RIDER_OFFLINE_AFTER_SEC (at most RIDER_OFFLINE_SWEEP_BATCH per call). Returns their ids. */
export async function sweepOffline(now = Date.now()): Promise<string[]> {
  const cutoff = now - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  return redis.sweepOfflineRiders(SEEN_KEY, GEO_KEY, cutoff, config.RIDER_OFFLINE_SWEEP_BATCH);
}

export function startOfflineSweeper(): () => Promise<void> {
  const log = moduleLogger('locations');
  const timer = setInterval(() => {
    sweepOffline()
      .then(async (ids) => {
        if (!ids.length) return;
        log.info({ count: ids.length }, 'riders went offline (no ping)');
        // Tell the customers of orders these riders carry (loaded here to avoid an import cycle with tracking).
        const { notifyRidersOffline } = await import('../tracking/notify.js');
        await notifyRidersOffline(ids);
      })
      .catch((err) => log.error({ err: (err as Error).message }, 'offline sweep failed'));
  }, config.OFFLINE_SWEEP_MS);
  return async () => clearInterval(timer);
}
