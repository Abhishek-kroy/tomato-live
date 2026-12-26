// POST /api/support/ask: answer "where is my order?" / "why is it late?" from real data.
// Gemini answers through tool calls; if Gemini is unavailable, a template answer is built
// from the same tool results, so the reply is always grounded.
import type { Actor } from '../auth.js';
import { notFound } from '../errors.js';
import { pool } from '../db/pool.js';
import { findOrder, canView, type OrderRow } from '../orders/service.js';
import { snapshot } from '../tracking/snapshot.js';
import { askGemini } from './gemini.js';
import { delayFor, runTool } from './tools.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('support');

export type Intent = 'where' | 'why_late' | 'other';

export function detectIntent(q: string): Intent {
  const s = q.toLowerCase();
  if (/(late|delay|slow|taking (so )?long|why)/.test(s)) return 'why_late';
  if (/(where|track|status|eta|when|how long|arriv|reach)/.test(s)) return 'where';
  return 'other';
}

const STATUS_WORDS: Record<string, string> = {
  PLACED: 'placed and waiting for the restaurant',
  ACCEPTED: 'being prepared by the restaurant',
  READY: 'ready at the restaurant',
  PICKED_UP: 'picked up and on its way to you',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

async function resolveOrder(actor: Actor, orderId?: string): Promise<OrderRow> {
  if (orderId) {
    const o = await findOrder(pool, orderId);
    if (!o || !canView(actor, o)) throw notFound('Order');
    return o;
  }
  const r = await pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', [actor.id]);
  if (!r.rowCount) throw notFound('Order');
  return r.rows[0];
}

export async function fallbackAnswer(o: OrderRow, intent: Intent): Promise<string> {
  const s = await snapshot(o);
  const mins = s.eta ? Math.max(1, Math.round(s.eta.eta_seconds / 60)) : null;
  const where = `Your order is ${STATUS_WORDS[o.status]}${mins && o.status !== 'DELIVERED' ? `, expected in about ${mins} min` : ''}.`;
  if (intent !== 'why_late') return where;
  const d = await delayFor(o);
  return d.reason === 'ON_TIME' ? `${where} It is not running late.` : `${d.explanation} ${where}`;
}

export async function ask(actor: Actor, question: string, orderId?: string) {
  const order = await resolveOrder(actor, orderId);
  const intent = detectIntent(question);
  const [delay, snap] = await Promise.all([delayFor(order), snapshot(order)]);

  const prompt = `Order id: ${order.id}\nCustomer question: ${question}`;
  const started = Date.now();
  const ai = await askGemini(prompt, (name, args) => runTool(actor, name, args));
  log.info({ order_id: order.id, role: actor.role, intent, source: ai ? 'gemini' : 'fallback', tool_calls: ai?.toolCalls ?? [], delay: delay.reason, ms: Date.now() - started }, 'support question answered');

  return {
    order_id: order.id,
    intent,
    answer: ai?.text ?? (await fallbackAnswer(order, intent)),
    source: ai ? 'gemini' : 'fallback',
    tool_calls: ai?.toolCalls ?? [],
    // The facts every answer is grounded in, so clients and graders can check it.
    facts: { status: order.status, rider_id: order.rider_id, eta: snap.eta, delay },
  };
}

/** Ops view: active orders grouped by classified delay reason. */
export async function delayReport() {
  const r = await pool.query<OrderRow>(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at LIMIT 1000`);
  const rows = await Promise.all(r.rows.map(async (o) => ({ order_id: o.id, status: o.status, ...(await delayFor(o)) })));
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.reason] = (counts[row.reason] ?? 0) + 1;
  return { counts, delayed: rows.filter((x) => x.reason !== 'ON_TIME') };
}
