// Whole flow with the real background workers: READY -> outbox -> queue -> matcher -> offer -> accept,
// with a customer watching over SSE while the rider moves.
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { startWorkers } from '../src/workers.js';
import { auth, makeActors, NEAR, pay, placeOrder, setStatus, setup } from './helpers.js';

let app: FastifyInstance;
let stopWorkers: () => Promise<void>;
let base: string;

beforeAll(async () => {
  app = await setup();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
  stopWorkers = await startWorkers();
});
afterAll(async () => {
  await stopWorkers();
  await app.close();
});

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 10000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
}

/** Reads SSE events from a fetch response body into an array. */
function collect(res: Response, events: Array<{ event: string; data: any }>) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const event = /^event: (.+)$/m.exec(chunk)?.[1];
        const data = /^data: (.+)$/m.exec(chunk)?.[1];
        if (event && data) events.push({ event, data: JSON.parse(data) });
      }
    }
  })().catch(() => {});
}

it('dispatches through the queue and streams status, location and ETA', async () => {
  const a = await makeActors(app, { riders: 3, restaurants: 1, customers: 1 }, 2);
  const order = (await placeOrder(app, a)).json();
  await pay(app, order.id);
  await setStatus(app, a.restaurants[0].token, order.id, 'ACCEPTED');

  const events: Array<{ event: string; data: any }> = [];
  const stream = await fetch(`${base}/api/orders/${order.id}/track?token=${a.customers[0].token}`);
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  collect(stream, events);
  await waitFor(async () => (events.some((e) => e.event === 'snapshot') ? true : undefined));

  await setStatus(app, a.restaurants[0].token, order.id, 'READY');

  // No direct call to the matcher: the worker must pick it up from the queue.
  const { rider, offerId } = await waitFor(async () => {
    for (const rd of a.riders) {
      const offers = (await app.inject({ method: 'GET', url: `/api/riders/${rd.id}/offers`, headers: auth(rd.token) })).json().offers;
      if (offers.length) return { rider: rd, offerId: offers[0].offer_id as string };
    }
    return undefined;
  });
  const accepted = await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offerId}/accept`, headers: auth(rider.token) });
  expect(accepted.json().rider_id).toBe(rider.id);

  const ping = await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: auth(rider.token), payload: { lat: NEAR.lat, lng: NEAR.lng } });
  expect(ping.statusCode).toBe(202);
  await setStatus(app, rider.token, order.id, 'PICKED_UP');
  await app.inject({ method: 'POST', url: `/api/riders/${rider.id}/location`, headers: auth(rider.token), payload: { lat: NEAR.lat + 0.001, lng: NEAR.lng } });
  await setStatus(app, rider.token, order.id, 'DELIVERED');

  await waitFor(async () => (events.some((e) => e.event === 'status' && e.data.status === 'DELIVERED') ? true : undefined));
  const types = events.map((e) => e.event);
  expect(types).toContain('location');
  expect(types).toContain('eta');
  const statuses = events.filter((e) => e.event === 'status').map((e) => e.data.status);
  expect(statuses).toEqual(expect.arrayContaining(['READY', 'PICKED_UP', 'DELIVERED']));
  const etas = events.filter((e) => e.event === 'eta').map((e) => e.data);
  expect(etas.every((e) => e.eta_seconds > 0 && e.eta_seconds < 3 * 3600)).toBe(true);
  expect(etas.some((e) => e.leg === 'to_customer')).toBe(true);
});
