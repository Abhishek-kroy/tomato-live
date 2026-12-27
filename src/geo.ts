export type Point = { lat: number; lng: number };

/** Redis GEO can only index latitudes within ±85.05112878 (the Web Mercator limit, per the GEOADD docs). */
export const GEO_MAX_LAT = 85.05112878;

const EARTH_RADIUS_KM = 6371;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in km. */
export function haversineKm(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/** Initial compass bearing from a to b, 0..360 degrees. */
export function bearingDeg(a: Point, b: Point): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Smallest angle between two bearings, 0..180. */
export function angleBetweenDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** A random point within maxKm of center (uniform over the disc), kept inside the range Redis GEO accepts. */
export function randomNear(center: Point, maxKm: number): Point {
  const r = maxKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (r / EARTH_RADIUS_KM) * (180 / Math.PI);
  const dLng = dLat / Math.cos(rad(center.lat));
  const lat = Math.min(GEO_MAX_LAT, Math.max(-GEO_MAX_LAT, center.lat + dLat * Math.sin(theta)));
  // Wrap across the antimeridian instead of going past ±180.
  const lng = ((((center.lng + dLng * Math.cos(theta) + 180) % 360) + 360) % 360) - 180;
  return { lat, lng };
}
