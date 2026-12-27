// G2 simulator: creates ORDERS orders and RIDERS moving riders against a running server, then checks
// from the outside that no order got two riders and no rider exceeded capacity.
//
//   BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=200 DURATION_SEC=120 npm run simulate
//
// The server must have EVAL_HOOKS_ENABLED=true and WEBHOOK_SECRET matching SIM_WEBHOOK_SECRET.
import { createHmac } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const RIDERS = Number(process.env.RIDERS ?? 100);
const ORDERS = Number(process.env.ORDERS ?? 200);
const RESTAURANTS = Number(process.env.RESTAURANTS ?? 20);
const CUSTOMERS = Number(process.env.CUSTOMERS ?? 50);
const DURATION_SEC = Number(process.env.DURATION_SEC ?? 120);
const CAPACITY = Number(process.env.RIDER_CAPACITY ?? 2);
const PING_MS = Number(process.env.PING_MS ?? 5000);
const SPEED_KMPH = Number(process.env.SIM_SPEED_KMPH ?? 300); // fast-forward so trips finish within the run
const SECRET = process.env.SIM_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NEAR = { lat: Number(process.env.NEAR_LAT ?? 12.9716), lng: Number(process.env.NEAR_LNG ?? 77.5946) };
const GRACE_SEC = Number(process.env.GRACE_SEC ?? 300); // after the run, time to finish deliveries

type Pt = { lat: number; lng: number };
type Actor = { id: string; token: string };
type Job = { orderId: string; pickup: Pt; dropoff: Pt; picked: boolean };

const stats = { created: 0, paid: 0, ready: 0, offersSeen: 0, accepted: 0, acceptConflicts: 0, delivered: 0, errors: 0 };
const acceptedBy = new Map<string, string[]>(); // order -> riders whose accept returned 200
const ownOrders = new Set<string>(); // orders this run created (a shared server may hold others)
let maxLoadSeen = 0;

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kmBetween = (a: Pt, b: Pt) => Math.hypot((a.lat - b.lat) * 111, (a.lng - b.lng) * 111 * Math.cos((a.lat * Math.PI) / 180));

function step(from: Pt, to: Pt, km: number): Pt {
  const d = kmBetween(from, to);
  if (d <= km) return { ...to };
  const f = km / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

async function riderLoop(rider: Actor, end: number) {
  let at: Pt = { lat: NEAR.lat + (Math.random() - 0.5) * 0.03, lng: NEAR.lng + (Math.random() - 0.5) * 0.03 };
  const jobs: Job[] = [];
  let lastPing = 0;
  while (Date.now() < end || jobs.length) {
    // Accept every live offer we see.
    const offers = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
    for (const o of offers.json?.offers ?? []) {
      stats.offersSeen++;
      const r = await call('POST', `/api/riders/${rider.id}/offers/${o.offer_id}/accept`, rider.token);
      if (r.status === 200) {
        stats.accepted++;
        acceptedBy.set(o.order_id, [...(acceptedBy.get(o.order_id) ?? []), rider.id]);
        jobs.push({ orderId: o.order_id, pickup: r.json.pickup, dropoff: r.json.dropoff, picked: false });
        maxLoadSeen = Math.max(maxLoadSeen, jobs.length);
        if (jobs.length > CAPACITY) console.error(`CAPACITY VIOLATION: rider ${rider.id} holds ${jobs.length}`);
      } else stats.acceptConflicts++;
    }

    // Move toward the next stop; pick up or deliver on arrival.
    const job = jobs.find((j) => !j.picked) ?? jobs[0];
    if (job) {
      const target = job.picked ? job.dropoff : job.pickup;
      at = step(at, target, (SPEED_KMPH * 1000) / 3_600_000);
      if (kmBetween(at, target) < 0.05) {
        const next = job.picked ? 'DELIVERED' : 'PICKED_UP';
        const r = await call('POST', `/api/orders/${job.orderId}/status`, rider.token, { status: next });
        if (r.status === 200) {
          if (next === 'PICKED_UP') job.picked = true;
          else {
            stats.delivered++;
            jobs.splice(jobs.indexOf(job), 1);
          }
        } else stats.errors++;
      }
    }
    if (Date.now() - lastPing >= PING_MS) {
      await call('POST', `/api/riders/${rider.id}/location`, rider.token, at);
      lastPing = Date.now();
    }
    await sleep(1000);
    if (Date.now() > end + GRACE_SEC * 1000) break; // grace period to finish deliveries
  }
}

async function orderFlow(customer: Actor, restaurant: Actor) {
  const created = await call('POST', '/api/orders', customer.token, { restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 1, price: 199 }] }, { 'idempotency-key': crypto.randomUUID() });
  if (created.status !== 201) return void stats.errors++;
  stats.created++;
  const order = created.json;
  ownOrders.add(order.id);

  const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex');
  const paid = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${t},v1=${sig}` });
  if (paid.status !== 200) return void stats.errors++;
  stats.paid++;

  await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  await sleep(500 + Math.random() * 2000);
  const ready = await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status === 200) stats.ready++;
}

async function main() {
  console.log(`Simulating ${ORDERS} orders and ${RIDERS} riders over ${DURATION_SEC}s against ${BASE}`);
  const actors = await call('POST', '/api/eval/actors', undefined, { riders: RIDERS, restaurants: RESTAURANTS, customers: CUSTOMERS, near: NEAR, rider_capacity: CAPACITY });
  if (actors.status !== 201) throw new Error(`eval/actors failed: ${actors.status} ${JSON.stringify(actors.json)}`);
  const { riders, restaurants, customers } = actors.json as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

  const end = Date.now() + DURATION_SEC * 1000;
  const riderRuns = riders.map((r) => riderLoop(r, end));

  const gap = (DURATION_SEC * 1000 * 0.8) / ORDERS; // spread orders over the first 80% of the run
  const flows: Promise<void>[] = [];
  for (let i = 0; i < ORDERS; i++) {
    flows.push(orderFlow(customers[i % customers.length], restaurants[i % restaurants.length]).catch(() => void stats.errors++));
    await sleep(gap);
  }
  await Promise.all(flows);
  const progress = setInterval(() => console.log(JSON.stringify(stats)), 10_000);
  await Promise.all(riderRuns);
  clearInterval(progress);

  const doubles = [...acceptedBy.entries()].filter(([, rs]) => rs.length > 1);
  console.log('\nResult', JSON.stringify(stats, null, 2));
  const own = [...acceptedBy.keys()].filter((id) => ownOrders.has(id)).length;
  console.log(`Orders assigned: ${own}/${stats.ready}`);
  // On a shared server, riders may also take READY orders left by earlier runs; that is correct dispatch.
  console.log(`Older orders on the server also taken by these riders: ${acceptedBy.size - own}`);
  console.log(`Double assignments: ${doubles.length}`);
  console.log(`Max orders held by one rider: ${maxLoadSeen} (capacity ${CAPACITY})`);
  process.exit(doubles.length || maxLoadSeen > CAPACITY ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
