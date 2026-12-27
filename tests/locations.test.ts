// Offline detection: the sweep finds and removes silent riders in one atomic Redis script.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config } from '../src/config.js';
import { redis } from '../src/redis.js';
import { isOnline, recordPing, sweepOffline } from '../src/locations/store.js';
import { NEAR, setup, teardown } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setup();
});
afterAll(() => teardown(app));

describe('offline sweep', () => {
  it('removes riders silent past RIDER_OFFLINE_AFTER_SEC from both sets and keeps the rest', async () => {
    const now = Date.now();
    await recordPing('silent', NEAR, now - (config.RIDER_OFFLINE_AFTER_SEC + 1) * 1000);
    await recordPing('fresh', NEAR, now);
    expect(await sweepOffline(now)).toEqual(['silent']);
    expect(await redis.zscore('riders:geo', 'silent')).toBeNull();
    expect(await redis.zscore('riders:lastseen', 'silent')).toBeNull();
    expect(await isOnline('fresh', now)).toBe(true);
    expect(await redis.zscore('riders:geo', 'fresh')).not.toBeNull();
  });

  it('removes at most RIDER_OFFLINE_SWEEP_BATCH riders per run', async () => {
    const old = Date.now() - 3600_000;
    const n = config.RIDER_OFFLINE_SWEEP_BATCH + 5;
    const ids = Array.from({ length: n }, (_, i) => `r${i}`);
    const m = redis.multi();
    for (const id of ids) m.zadd('riders:lastseen', old, id).geoadd('riders:geo', NEAR.lng, NEAR.lat, id);
    await m.exec();
    expect((await sweepOffline()).length).toBe(config.RIDER_OFFLINE_SWEEP_BATCH);
    expect((await sweepOffline()).length).toBe(5);
  });
});
