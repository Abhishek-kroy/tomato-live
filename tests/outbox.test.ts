// Outbox relay: many READY changes at once become one queued match job (each job runs a full tick anyway).
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { pool } from '../src/db/pool.js';
import { dispatchQueue } from '../src/dispatch/queue.js';
import { relayOnce } from '../src/outbox/relay.js';
import { setup, teardown } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await setup();
});
afterAll(async () => {
  await dispatchQueue().obliterate({ force: true });
  await teardown(app);
});

it('relays 20 outbox rows as a single waiting match job, and marks all 20 sent', async () => {
  const q = dispatchQueue();
  await q.obliterate({ force: true });
  await pool.query(`UPDATE outbox SET sent_at = now() WHERE sent_at IS NULL`);
  for (let i = 0; i < 20; i++) await pool.query(`INSERT INTO outbox (topic, payload) VALUES ('order.ready', '{}')`);

  expect(await relayOnce()).toBe(20);
  const waiting = (await q.getJobs(['waiting', 'prioritized'])).filter((j) => j.name === 'match');
  expect(waiting).toHaveLength(1);
  expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE sent_at IS NULL`)).rows[0].n).toBe(0);
});
