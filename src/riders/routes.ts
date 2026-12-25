import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { assertSelf, requireRole } from '../auth.js';
import { recordPing } from '../locations/store.js';
import { acceptOffer, listOffers } from '../dispatch/offers.js';
import { toOrderJson } from '../orders/service.js';
import { fanOutRiderLocation } from '../tracking/fanout.js';

const pingBody = z.preprocess(
  (raw) => {
    const b = (raw ?? {}) as Record<string, unknown>;
    return { lat: b.lat ?? b.latitude, lng: b.lng ?? b.longitude ?? b.lon };
  },
  z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }),
);

const riderParam = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });

export async function riderRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/riders/:id/location', {
    onRequest: requireRole('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Location ping (every ~5 s). Stored in Redis GEO; silent for 60 s means offline.', params: riderParam, body: pingBody },
  }, async (req, reply) => {
    assertSelf(req.actor!, req.params.id);
    await recordPing(req.params.id, req.body);
    await fanOutRiderLocation(req.params.id, req.body);
    return reply.status(202).send({ ok: true });
  });

  r.get('/api/riders/:id/offers', {
    onRequest: requireRole('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Live (pending, unexpired) offers for this rider.', params: riderParam },
  }, async (req) => listOffers(req.actor!, req.params.id));

  r.post('/api/riders/:id/offers/:offerId/accept', {
    onRequest: requireRole('rider', 'admin'),
    schema: { tags: ['riders'], summary: 'Accept an offer within its 30 s window. Late or conflicting accepts return 409.', params: offerParams },
  }, async (req) => toOrderJson(await acceptOffer(req.actor!, req.params.id, req.params.offerId)));
}
