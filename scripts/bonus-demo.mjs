// Shows the bonus features on a running server in about 20 requests, so anyone can verify them live:
//   1. surge: the only rider is ~6 km away (outside DISPATCH_RADIUS_KM = 5), two orders turn READY, and both offers
//      reach that rider with surge: true (and the same batch_id: batching);
//   2. rate limiting: 21 support questions in a minute from one user; the 21st gets 429. The questions are empty, so
//      each of the first 20 is a cheap 400 and no AI call is made.
//
//   node scripts/bonus-demo.mjs https://tomato-live-d06d.onrender.com
import { createHmac, randomUUID } from 'node:crypto';

const U = process.argv[2] ?? 'http://localhost:3000';
const SECRET = process.env.SIM_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, token, body, headers = {}) {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(U + path, {
    method,
    headers: { ...(raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json };
}

const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;

// A fresh area each run, so riders and orders from other tests can't take part.
const near = { lat: 8 + Math.random() * 20, lng: 70 + Math.random() * 15 };
const a = (await call('POST', '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 })).json;
const [rider] = a.riders;
const [shop] = a.restaurants;
const [customer] = a.customers;

console.log('1. Surge-aware assignment (and batching)');
// The only rider stands ~6 km north of the area: outside the normal 5 km radius.
await call('POST', `/api/riders/${rider.id}/location`, rider.token, { lat: near.lat + 0.054, lng: near.lng });
const orders = [];
for (let i = 0; i < 2; i++) {
  const o = (await call('POST', '/api/orders', customer.token, { restaurant_id: shop.id, items: [{ name: 'Thali', quantity: 1, price: 199 }] }, { 'idempotency-key': randomUUID() })).json;
  const raw = JSON.stringify({ id: `evt_${o.id}`, type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(raw) });
  await call('POST', `/api/orders/${o.id}/status`, shop.token, { status: 'ACCEPTED' });
  orders.push(o.id);
}
for (const id of orders) await call('POST', `/api/orders/${id}/status`, shop.token, { status: 'READY' });

let offers = [];
for (let i = 0; i < 15 && offers.length < 2; i++) {
  await sleep(1000);
  offers = (await call('GET', `/api/riders/${rider.id}/offers`, rider.token)).json?.offers ?? [];
}
for (const f of offers) console.log(`   offer for order ${f.order_id}: surge=${f.surge}, batch_id=${f.batch_id}`);
const surgeOk = offers.length === 2 && offers.every((f) => f.surge === true);
console.log(`   ${surgeOk ? 'PASS' : 'FAIL'}: the only rider, 6 km away, got both orders with surge: true`);

// Clean up: the customer may cancel a READY order no rider has accepted.
for (const id of orders) await call('POST', `/api/orders/${id}/status`, customer.token, { status: 'CANCELLED', reason: 'bonus demo' });

console.log('2. Rate limiting on POST /api/support/ask (20 per user per minute)');
const codes = {};
let first429 = null;
for (let i = 1; i <= 21; i++) {
  const r = await call('POST', '/api/support/ask', customer.token, { question: '' });
  codes[r.status] = (codes[r.status] ?? 0) + 1;
  if (r.status === 429 && !first429) first429 = { n: i, body: r.json };
}
console.log(`   status counts: ${JSON.stringify(codes)}`);
if (first429) console.log(`   request ${first429.n} -> 429 ${JSON.stringify(first429.body)}`);
console.log(`   ${first429 ? 'PASS' : 'FAIL'}: the limit returns 429 once it is used up`);
process.exit(surgeOk && first429 ? 0 : 1);
