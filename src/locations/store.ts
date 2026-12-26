// Rider locations live in Redis only (no Postgres write per ping):
//   riders:geo       GEO set   -> nearest-rider search (GEOSEARCH)
//   riders:lastseen  ZSET      -> score = last ping time (ms), for offline detection
//   rider:<id>:orders SET      -> orders the rider is carrying, to fan out tracking events
import { config } from '../config.js';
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

export async function isOnline(riderId: string, now = Date.now()): Promise<boolean> {
  const seen = await redis.zscore(SEEN_KEY, riderId);
  return seen !== null && now - Number(seen) <= config.RIDER_OFFLINE_AFTER_SEC * 1000;
}

export type NearbyRider = { riderId: string; distanceKm: number; location: Point };

/** Online riders within radiusKm of p, nearest first. */
export async function nearbyRiders(p: Point, radiusKm: number, count: number): Promise<NearbyRider[]> {
  const rows = (await redis.geosearch(
    GEO_KEY, 'FROMLONLAT', p.lng, p.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', count, 'WITHDIST', 'WITHCOORD',
  )) as Array<[string, string, [string, string]]>;
  return rows.map(([riderId, dist, [lng, lat]]) => ({
    riderId,
    distanceKm: Number(dist),
    location: { lat: Number(lat), lng: Number(lng) },
  }));
}

/** Removes riders silent for longer than RIDER_OFFLINE_AFTER_SEC. Returns their ids. */
export async function sweepOffline(now = Date.now()): Promise<string[]> {
  const cutoff = now - config.RIDER_OFFLINE_AFTER_SEC * 1000;
  const stale = await redis.zrangebyscore(SEEN_KEY, '-inf', `(${cutoff}`);
  if (stale.length) await redis.multi().zrem(GEO_KEY, ...stale).zrem(SEEN_KEY, ...stale).exec();
  return stale;
}

export function startOfflineSweeper(): () => Promise<void> {
  const log = moduleLogger('locations');
  const timer = setInterval(() => {
    sweepOffline()
      .then((ids) => ids.length && log.info({ count: ids.length }, 'riders went offline (no ping)'))
      .catch((err) => log.error({ err: (err as Error).message }, 'offline sweep failed'));
  }, config.OFFLINE_SWEEP_MS);
  return async () => clearInterval(timer);
}
