// Coordinates: inputs stop at the latitude Redis GEO can index, and generated test points stay in range.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { GEO_MAX_LAT, randomNear } from '../src/geo.js';
import { auth, makeActors, setup, teardown } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setup();
});
afterAll(() => teardown(app));

describe('coordinate limits', () => {
  it('rejects a restaurant registered beyond the Redis GEO latitude limit with 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { role: 'restaurant', name: 'polar', location: { lat: 86, lng: 10 } } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a rider ping beyond the latitude limit with 400', async () => {
    const a = await makeActors(app, { riders: 1 });
    const res = await app.inject({ method: 'POST', url: `/api/riders/${a.riders[0].id}/location`, headers: auth(a.riders[0].token), payload: { lat: 89.9, lng: 0 } });
    expect(res.statusCode).toBe(400);
  });

  it.each([
    { lat: GEO_MAX_LAT, lng: 0 },
    { lat: -GEO_MAX_LAT, lng: -180 },
    { lat: 0, lng: 180 },
    { lat: 0.5, lng: 179.9995 },
  ])('randomNear(%o) stays inside lat ±85.05112878 and lng ±180', (center) => {
    for (let i = 0; i < 200; i++) {
      const p = randomNear(center, 3);
      expect(Math.abs(p.lat)).toBeLessThanOrEqual(GEO_MAX_LAT);
      expect(p.lng).toBeGreaterThanOrEqual(-180);
      expect(p.lng).toBeLessThan(180);
    }
  });
});
