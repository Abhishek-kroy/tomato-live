// Benchmarks each AI provider on real questions about real orders, one per order status.
// For every answer it records latency, which tools were called, and whether it passes the grounding check,
// then writes the results to benchmarks/ so runs can be compared.
//
// Usage (needs GEMINI_API_KEYS / GROQ_API_KEYS in .env, Postgres and Redis running):
//   DATABASE_URL=.../tomato_sim REDIS_URL=redis://localhost:6379/2 npx tsx scripts/benchmark-ai.ts
import { mkdir, writeFile } from 'node:fs/promises';
import { buildApp } from '../src/app.js';
import { routes } from '../src/routes.js';
import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';
import { redis } from '../src/redis.js';
import { config } from '../src/config.js';
import { askGemini } from '../src/support/gemini.js';
import { askGroq } from '../src/support/groq.js';
import { checkGrounding } from '../src/support/grounding.js';
import { runTool } from '../src/support/tools.js';
import type { Status } from '../src/orders/stateMachine.js';

const STATUSES: Status[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];
const QUESTIONS = ['Where is my order?', 'Why is my order taking so long?'];
// Space requests so the free per-minute limits are never the reason for a failure (3 model calls per question at most).
const GAP_MS = { gemini: Math.ceil((3 * 60000) / config.GEMINI_RPM_PER_KEY), groq: Math.ceil((3 * 60000) / config.GROQ_RPM_PER_KEY) };

type Row = { provider: string; model: string; status: Status; question: string; ok: boolean; grounded: boolean; reason: string; ms: number; tool_calls: string[]; answer: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))] : 0);

async function main() {
  await migrate();
  const app = await buildApp(routes);
  await app.ready();

  // One customer, one restaurant, one rider, and one order in each status.
  const actors = (await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } } })).json();
  const customer = { id: actors.customers[0].id, role: 'customer' as const };
  const riderId = actors.riders[0].id;
  const orders: Array<{ id: string; status: Status }> = [];
  for (const status of STATUSES) {
    const o = (await app.inject({
      method: 'POST', url: '/api/orders',
      headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': crypto.randomUUID() },
      payload: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Thali', quantity: 1, price: 199 }] },
    })).json();
    // Benchmark data only: put the order straight into the status under test.
    const withRider = status === 'PICKED_UP' || status === 'DELIVERED';
    await pool.query(
      `UPDATE orders SET status = $2, paid = $2 <> 'PLACED', rider_id = $3,
              accepted_at = CASE WHEN $2 IN ('ACCEPTED','READY','PICKED_UP','DELIVERED') THEN now() - interval '20 min' END,
              ready_at = CASE WHEN $2 IN ('READY','PICKED_UP','DELIVERED') THEN now() - interval '10 min' END,
              picked_up_at = CASE WHEN $2 IN ('PICKED_UP','DELIVERED') THEN now() - interval '5 min' END,
              delivered_at = CASE WHEN $2 = 'DELIVERED' THEN now() END,
              cancelled_at = CASE WHEN $2 = 'CANCELLED' THEN now() END
        WHERE id = $1`,
      [o.id, status, withRider ? riderId : null],
    );
    orders.push({ id: o.id, status });
  }

  const providers = [
    { name: 'gemini', model: config.GEMINI_MODEL, ask: askGemini, enabled: config.GEMINI_API_KEYS.length > 0 },
    { name: 'groq', model: config.GROQ_MODEL, ask: askGroq, enabled: config.GROQ_API_KEYS.length > 0 },
  ] as const;

  const rows: Row[] = [];
  await Promise.all(providers.filter((p) => p.enabled).map(async (p) => {
    for (const o of orders) {
      for (const question of QUESTIONS) {
        const started = Date.now();
        const ans = await p.ask(`Order id: ${o.id}\nCustomer question: ${question}`, (name, args) => runTool(customer, name, args));
        const ms = Date.now() - started;
        const g = ans ? checkGrounding(ans.text, o.status, ans.toolCalls) : { ok: false as const, reason: 'no answer (error or timeout, see logs)' };
        const row: Row = { provider: p.name, model: p.model, status: o.status, question, ok: !!ans, grounded: g.ok, reason: g.ok ? '' : g.reason, ms, tool_calls: ans?.toolCalls ?? [], answer: ans?.text ?? '' };
        rows.push(row);
        console.log(`${p.name.padEnd(6)} ${o.status.padEnd(9)} ${(ms + 'ms').padStart(7)} ${g.ok ? 'GROUNDED' : 'REJECTED ' + row.reason} | ${row.answer.slice(0, 110)}`);
        await sleep(GAP_MS[p.name]);
      }
    }
  }));

  const summary = providers.filter((p) => p.enabled).map((p) => {
    const mine = rows.filter((r) => r.provider === p.name);
    const ms = mine.filter((r) => r.ok).map((r) => r.ms);
    return {
      provider: p.name, model: p.model, questions: mine.length,
      answered: mine.filter((r) => r.ok).length, grounded: mine.filter((r) => r.grounded).length,
      p50_ms: pct(ms, 50), p95_ms: pct(ms, 95), max_ms: Math.max(0, ...ms),
    };
  });
  console.table(summary);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await mkdir('benchmarks', { recursive: true });
  await writeFile(`benchmarks/ai-${stamp}.json`, JSON.stringify({ at: new Date().toISOString(), config: { gemini_model: config.GEMINI_MODEL, gemini_thinking: config.GEMINI_THINKING_LEVEL ?? 'model default', gemini_timeout_ms: config.GEMINI_TIMEOUT_MS, groq_model: config.GROQ_MODEL, groq_timeout_ms: config.GROQ_TIMEOUT_MS }, summary, rows }, null, 2));
  console.log(`Saved benchmarks/ai-${stamp}.json`);

  await app.close();
  await pool.end();
  redis.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
