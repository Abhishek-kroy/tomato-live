import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { requireRole } from '../auth.js';
import { ask, delayReport } from './service.js';
import { keyPool } from './gemini.js';
import { groqKeyPool } from './groq.js';
import { text } from '../schemas.js';

const askBody = z.preprocess(
  (raw) => {
    const b = (raw ?? {}) as Record<string, unknown>;
    return { question: b.question ?? b.message ?? b.query ?? b.q, order_id: b.order_id ?? b.orderId };
  },
  z.object({ question: text(1000, { multiline: true }), order_id: z.uuid().optional() }),
);

export async function supportRoutes(app: FastifyInstance) {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post('/api/support/ask', {
    onRequest: requireRole('customer', 'admin'),
    schema: {
      tags: ['support'],
      summary: 'Ask "where is my order?" or "why is it late?". Answers come only from real order data via tool calls.',
      body: askBody,
    },
  }, async (req) => ask(req.actor!, req.body.question, req.body.order_id));

  r.get('/api/admin/delays', {
    onRequest: requireRole('admin'),
    schema: { tags: ['support'], summary: 'Ops: active orders by classified delay reason.' },
  }, async () => delayReport());

  r.get('/api/admin/ai-keys', {
    onRequest: requireRole('admin'),
    schema: { tags: ['support'], summary: 'Ops: health of the Gemini and Groq key pools (keys are never shown).' },
  }, async () => ({ keys: keyPool.status(), groq_keys: groqKeyPool.status() }));
}
