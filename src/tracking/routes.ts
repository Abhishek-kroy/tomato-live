// GET /api/orders/:id/track — Server-Sent Events.
// Events: "snapshot" first, then "status", "location" and "eta" as they happen; a comment heartbeat keeps proxies open.
// Browsers' EventSource can't send headers, so the token may also be passed as ?token=.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { config } from '../config.js';
import { requireRole } from '../auth.js';
import { getOrderFor } from '../orders/service.js';
import { listen } from './hub.js';
import { snapshot } from './snapshot.js';

const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

function tokenFromQuery(req: FastifyRequest) {
  const token = (req.query as { token?: string }).token;
  if (token && !req.headers.authorization) req.headers.authorization = `Bearer ${token}`;
}

export async function trackingRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const viewer = requireRole('customer', 'restaurant', 'rider', 'admin');

  r.get('/api/orders/:id/track', {
    onRequest: async (req) => {
      tokenFromQuery(req);
      await viewer(req);
    },
    config: { rateLimit: false },
    schema: {
      tags: ['tracking'],
      summary: 'Live tracking stream (SSE): snapshot, then status / location / eta events.',
      params: z.object({ id: z.uuid() }),
      querystring: z.object({ token: z.string().optional() }),
    },
  }, async (req, reply) => {
    const order = await getOrderFor(req.actor!, req.params.id);
    const initial = await snapshot(order);

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', initial);
    if (TERMINAL.has(initial.status)) return res.end();
    const openedAt = Date.now();
    req.log.info({ order_id: order.id, role: req.actor!.role }, 'tracking stream opened');

    let closed = false;
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), config.SSE_HEARTBEAT_MS);
    const stop = await listen(order.id, (message) => {
      const event = JSON.parse(message) as { type: string; status?: string };
      send(event.type, event);
      if (event.type === 'status' && event.status && TERMINAL.has(event.status)) close();
    });
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      void stop();
      res.end();
      req.log.info({ order_id: order.id, open_sec: Math.round((Date.now() - openedAt) / 1000) }, 'tracking stream closed');
    }
    req.raw.on('close', close);
  });

  // Plain JSON version of the same state, for clients that poll.
  r.get('/api/orders/:id/tracking', {
    onRequest: viewer,
    schema: { tags: ['tracking'], summary: 'Current status, rider location and ETA as JSON.', params: z.object({ id: z.uuid() }) },
  }, async (req) => snapshot(await getOrderFor(req.actor!, req.params.id)));
}
