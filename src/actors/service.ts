// Creating users of each role. Used by registration and by the graders' /api/eval/actors hook.
import type pg from 'pg';
import { config } from '../config.js';
import { signToken, type Role } from '../auth.js';
import { recordPing } from '../locations/store.js';
import type { Point } from '../geo.js';

export async function createUser(c: pg.PoolClient, role: Role, name: string, at?: Point): Promise<string> {
  const r = await c.query<{ id: string }>('INSERT INTO users (role, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id', [
    role, name, at?.lat ?? null, at?.lng ?? null,
  ]);
  return r.rows[0].id;
}

export async function createRestaurant(c: pg.PoolClient, name: string, at: Point, prepTimeSec = config.DEFAULT_PREP_TIME_SEC) {
  const id = await createUser(c, 'restaurant', name, at);
  await c.query('INSERT INTO restaurants (id, lat, lng, prep_time_sec) VALUES ($1, $2, $3, $4)', [id, at.lat, at.lng, prepTimeSec]);
  return { id, token: signToken({ id, role: 'restaurant' }) };
}

export async function createRider(c: pg.PoolClient, name: string, capacity: number) {
  const id = await createUser(c, 'rider', name);
  await c.query('INSERT INTO riders (id, capacity) VALUES ($1, $2)', [id, capacity]);
  return { id, token: signToken({ id, role: 'rider' }), capacity };
}

/** A rider becomes dispatchable as soon as it reports a location. */
export async function placeRider(riderId: string, at: Point) {
  await recordPing(riderId, at);
}
