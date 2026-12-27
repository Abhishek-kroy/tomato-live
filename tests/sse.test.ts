// SSE subscribes before it reads the snapshot, so an event published while the snapshot is being read
// still reaches the client (found by the blind judge: snapshot-then-subscribe had a gap).
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { publish } from '../src/tracking/publish.js';
import { makeActors, placeOrder, setup, teardown } from './helpers.js';

// Publish a location event in the middle of reading the snapshot: exactly the old gap.
vi.mock('../src/tracking/snapshot.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/tracking/snapshot.js')>();
  return {
    ...real,
    snapshot: async (order: { id: string }) => {
      const s = await real.snapshot(order as never);
      await publish(order.id, { type: 'location', lat: 1, lng: 2, at: new Date().toISOString() });
      await new Promise((r) => setTimeout(r, 200));
      return s;
    },
  };
});

let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  app = await setup();
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
});
afterAll(() => teardown(app));

it('delivers an event published while the snapshot was being read, right after the snapshot', async () => {
  const a = await makeActors(app, { restaurants: 1, customers: 1 });
  const order = (await placeOrder(app, a)).json();
  const controller = new AbortController();
  const res = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`, { signal: controller.signal });
  const reader = res.body!.getReader();
  let text = '';
  const end = Date.now() + 5000;
  while (!text.includes('event: location') && Date.now() < end) text += new TextDecoder().decode((await reader.read()).value);
  controller.abort();
  const types = [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
  expect(types.slice(0, 2)).toEqual(['snapshot', 'location']);
});
