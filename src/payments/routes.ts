import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from '@fastify/type-provider-zod';
import { z } from 'zod/v4';
import { config } from '../config.js';
import { AppError, notFound } from '../errors.js';
import { withTx } from '../db/pool.js';
import { logEvent } from '../orders/service.js';
import { verifySignature } from './signature.js';
import { money, text } from '../schemas.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('payments');

// Same cap as an order total; also keeps the value inside the numeric(12,2) inbox column (a bigger one was a 500).
const MAX_AMOUNT = 10000000;

const eventBody = z.object({
  id: z.preprocess((v) => (typeof v === 'number' ? String(v) : v), text(255)),
  type: text(100),
  // Money has whole paise only (as payment providers send integer minor units), so 1.0000000001 is rejected.
  data: z.object({ order_id: z.uuid(), amount: money(0, MAX_AMOUNT) }),
});

export async function paymentRoutes(app: FastifyInstance) {
  app.withTypeProvider<ZodTypeProvider>().post('/api/payments/webhook', {
    schema: {
      tags: ['payments'],
      summary: 'Signed payment webhook. A forged event or one older than 300 s gets 401; the same event again gets 200 with duplicate: true and changes nothing (processed once, as Stripe recommends).',
      security: [],
      body: eventBody,
    },
    // Verify the signature before anything else touches the request.
    preValidation: async (req) => {
      // The signature is over the exact raw JSON bytes, which are kept only for application/json.
      if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
        throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the webhook as application/json');
      }
      const check = verifySignature(
        req.headers['x-signature'] as string | undefined,
        (req as { rawBody?: string }).rawBody ?? '',
        config.WEBHOOK_SECRET,
        config.WEBHOOK_TOLERANCE_SEC,
      );
      if (!check.ok) {
        log.warn({ reason: check.reason, ip: req.ip }, 'payment webhook rejected: bad signature');
        throw new AppError(401, `SIGNATURE_${check.reason}`, 'Webhook signature verification failed');
      }
    },
  }, async (req) => {
    const ev = req.body;
    const result = await withTx(async (c) => {
      const order = await c.query<{ total: string; status: string }>('SELECT total, status FROM orders WHERE id = $1 FOR UPDATE', [ev.data.order_id]);
      if (!order.rowCount) throw notFound('Order');

      // Inbox: the event id is unique, so a redelivered event is a no-op.
      const ins = await c.query(
        `INSERT INTO payment_events (id, order_id, type, amount) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
        [ev.id, ev.data.order_id, ev.type, ev.data.amount],
      );
      if (!ins.rowCount) return { duplicate: true, paid: false };

      if (ev.type !== 'payment.succeeded') return { duplicate: false, paid: false };
      // A payment counts only if it pays this order in full, and a cancelled order cannot become paid.
      // Throwing rolls back the inbox row too, so a corrected event can still be delivered.
      if (Math.round(ev.data.amount * 100) !== Math.round(Number(order.rows[0].total) * 100)) {
        throw new AppError(409, 'AMOUNT_MISMATCH', `Payment amount ${ev.data.amount} does not equal the order total ${order.rows[0].total}`);
      }
      if (order.rows[0].status === 'CANCELLED') throw new AppError(409, 'ORDER_CANCELLED', 'Order is cancelled; payment not applied');
      const upd = await c.query(`UPDATE orders SET paid = true, paid_at = now(), updated_at = now() WHERE id = $1 AND NOT paid`, [ev.data.order_id]);
      await logEvent(c, ev.data.order_id, 'payment', { data: { event_id: ev.id, amount: ev.data.amount } });
      return { duplicate: false, paid: upd.rowCount === 1 };
    });
    log.info({ event_id: ev.id, type: ev.type, order_id: ev.data.order_id, amount: ev.data.amount, ...result }, result.duplicate ? 'payment webhook duplicate ignored' : 'payment webhook processed');
    return { received: true, duplicate: result.duplicate, paid: result.paid };
  });
}
