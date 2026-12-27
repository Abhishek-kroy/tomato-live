// POST /api/support/ask: answer "where is my order?" / "why is it late?" from real data.
// An AI model answers through tool calls (Gemini first, Groq if Gemini fails); an answer is used only if
// it passes the grounding check. Otherwise a template answer is built from the same real data.
import type { Actor } from '../auth.js';
import { notFound } from '../errors.js';
import { pool } from '../db/pool.js';
import { findOrder, canView, type OrderRow } from '../orders/service.js';
import { snapshot } from '../tracking/snapshot.js';
import { getLocations } from '../locations/store.js';
import { classifyDelay } from './delay.js';
import { askGemini } from './gemini.js';
import { askGroq } from './groq.js';
import { checkGrounding } from './grounding.js';
import type { AiAnswer } from './llm.js';
import { delayFor, runTool, STATUS_WORDS } from './tools.js';
import { moduleLogger } from '../logger.js';

const log = moduleLogger('support');

export type Intent = 'where' | 'why_late' | 'other';

export function detectIntent(q: string): Intent {
  const s = q.toLowerCase();
  if (/(late|delay|slow|taking (so )?long|why)/.test(s)) return 'why_late';
  if (/(where|track|status|eta|when|how long|arriv|reach)/.test(s)) return 'where';
  return 'other';
}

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
  const d = await delayFor(o);
  // A lost rider is news for "where is my order?" too, not only for "why is it late?".
  if (intent !== 'why_late') return d.reason === 'RIDER_OFFLINE' ? `${d.explanation} ${where}` : where;
  return d.reason === 'ON_TIME' ? `${where} It is not running late.` : `${d.explanation} ${where}`;
}

export async function ask(actor: Actor, question: string, orderId?: string) {
  const order = await resolveOrder(actor, orderId);
  const intent = detectIntent(question);
  const [delay, snap] = await Promise.all([delayFor(order), snapshot(order)]);

  const prompt = `Order id: ${order.id}\nCustomer question: ${question}`;
  const tools = (name: string, args: Record<string, unknown>) => runTool(actor, name, args);
  const started = Date.now();

  // Provider chain: Gemini, then Groq. An answer is used only if it passes the grounding check;
  // otherwise the next provider is tried, and last the template built from the same real data.
  let ai: AiAnswer | null = null;
  for (const provider of [askGemini, askGroq]) {
    const answer = await provider(prompt, tools);
    if (!answer) continue;
    const grounded = checkGrounding(answer.text, order.status, answer.toolCalls, delay.reason);
    if (grounded.ok) {
      ai = answer;
      break;
    }
    log.warn({ order_id: order.id, provider: answer.provider, reason: grounded.reason, answer: answer.text.slice(0, 200) }, 'ai answer rejected by grounding check');
  }
  log.info({ order_id: order.id, role: actor.role, intent, source: ai?.provider ?? 'fallback', tool_calls: ai?.toolCalls ?? [], delay: delay.reason, ms: Date.now() - started }, 'support question answered');

  return {
    order_id: order.id,
    intent,
    answer: ai?.text ?? (await fallbackAnswer(order, intent)),
    source: ai?.provider ?? 'fallback',
    tool_calls: ai?.toolCalls ?? [],
    // The facts every answer is grounded in, so clients and graders can check it.
    facts: { status: order.status, rider_id: order.rider_id, eta: snap.eta, delay },
  };
}

/** Ops view: active orders grouped by classified delay reason. */
export async function delayReport() {
  // One query (with each restaurant's prep time) and one Redis call for all rider locations.
  const r = await pool.query<OrderRow & { prep_time_sec: number }>(
    `SELECT o.*, r.prep_time_sec FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY o.created_at LIMIT 1000`,
  );
  const withRider = r.rows.filter((o) => o.rider_id);
  const locations = await getLocations(withRider.map((o) => o.rider_id!));
  const riderAt = new Map(withRider.map((o, i) => [o.id, locations[i]]));
  const now = Date.now();
  const rows = r.rows.map((o) => ({
    order_id: o.id,
    status: o.status,
    ...classifyDelay({
      status: o.status, paid: o.paid, rider_id: o.rider_id, created_at: o.created_at, accepted_at: o.accepted_at,
      ready_at: o.ready_at, picked_up_at: o.picked_up_at, prep_time_sec: o.prep_time_sec,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
      riderAt: riderAt.get(o.id) ?? null,
    }, now, 'ops'),
  }));
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.reason] = (counts[row.reason] ?? 0) + 1;
  return { counts, delayed: rows.filter((x) => x.reason !== 'ON_TIME') };
}
