// Checks every row of the brief's evaluation checklist against a running deployment.
// Usage: node verify-live.mjs https://tomato-live-d06d.onrender.com
import { createHmac, randomUUID } from 'node:crypto';

const U = process.argv[2] ?? 'http://localhost:3000';
const SECRET = process.env.SIM_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
// Admins come from the eval hook only with this secret (the deployment's EVAL_ADMIN_SECRET); without it the admin check is skipped.
const ADMIN_SECRET = process.env.EVAL_ADMIN_SECRET;
const results = [];
const check = (area, name, ok, detail = '') => {
  results.push({ area, name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${area}] ${name}${detail ? '  -- ' + detail : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, token, body, headers = {}) {
  const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(U + path, {
    method,
    headers: { ...(raw ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw,
  });
  let json = null;
  try { json = await r.json(); } catch {}
  return { status: r.status, json, headers: r.headers };
}
const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
async function pay(orderId, amount, eventId = randomUUID()) {
  const raw = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(raw) });
}
// A random point far from other tests, so only this run's riders are nearby.
const randomPoint = () => ({ lat: 8 + Math.random() * 20, lng: 70 + Math.random() * 15 });
const actors = (n, near, capacity = 2) => call('POST', '/api/eval/actors', undefined, { riders: n.riders ?? 0, restaurants: n.restaurants ?? 0, customers: n.customers ?? 0, admins: n.admins ?? 0, near, rider_capacity: capacity }, ADMIN_SECRET ? { 'x-eval-admin-secret': ADMIN_SECRET } : {});
const newOrder = (c, restaurantId, key = randomUUID(), price = 199) =>
  call('POST', '/api/orders', c.token, { restaurant_id: restaurantId, items: [{ name: 'Thali', quantity: 1, price }] }, { 'idempotency-key': key });

// SSE reader: collects events for one order.
function track(orderId, token) {
  const events = [];
  const ctrl = new AbortController();
  const done = (async () => {
    try {
      const r = await fetch(`${U}/api/orders/${orderId}/track`, { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
      events.status = r.status;
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (ev) events.push({ event: ev, data: data ? JSON.parse(data) : null, at: Date.now() });
        }
      }
    } catch {}
  })();
  return { events, stop: () => { ctrl.abort(); return done; } };
}

async function main() {
  console.log(`Verifying ${U}\n`);

  // ---------- API design and auth (10) ----------
  const docs = await fetch(U + '/docs/json');
  const spec = await docs.json();
  check('API', 'OpenAPI at /docs', docs.status === 200 && !!spec.paths, `${Object.keys(spec.paths ?? {}).length} paths`);
  for (const p of ['/api/orders', '/api/orders/{id}/status', '/api/riders/{id}/location', '/api/riders/{id}/offers/{offerId}/accept', '/api/orders/{id}', '/api/orders/{id}/track', '/api/eval/actors', '/api/riders/{id}/offers', '/api/payments/webhook', '/api/support/ask']) {
    check('API', `contract route documented: ${p}`, !!spec.paths?.[p]);
  }
  const near = randomPoint();
  const a = await actors({ riders: 2, restaurants: 1, customers: 2, admins: ADMIN_SECRET ? 1 : 0 }, near);
  check('API', 'eval hook returns brief shape', a.status === 201 && a.json.riders?.[0]?.id && a.json.riders[0].token && a.json.riders[0].capacity === 2 && a.json.restaurants?.[0]?.token && a.json.customers?.[0]?.token, `status ${a.status}`);
  const [r1, r2] = a.json.riders; const rest = a.json.restaurants[0]; const [cust, other] = a.json.customers; const admin = a.json.admins?.[0];
  const noTok = await call('GET', `/api/orders/${randomUUID()}`);
  check('API', 'no token -> 401 in shared error format', noTok.status === 401 && !!noTok.json?.error?.code && !!noTok.json?.error?.message, JSON.stringify(noTok.json));
  const wrongRole = await call('POST', '/api/orders', r1.token, { restaurant_id: rest.id, items: [{ name: 'x', quantity: 1, price: 1 }] }, { 'idempotency-key': randomUUID() });
  check('API', 'wrong role -> 403', wrongRole.status === 403, `${wrongRole.status} ${wrongRole.json?.error?.code}`);
  const bad = await call('POST', '/api/orders', cust.token, { restaurant_id: 'nope', items: [] }, { 'idempotency-key': randomUUID() });
  check('API', 'invalid input -> 400 VALIDATION_ERROR', bad.status === 400 && bad.json?.error?.code === 'VALIDATION_ERROR', `${bad.status} ${bad.json?.error?.code}`);
  const rl = await call('GET', '/health');
  check('Bonus', 'rate limiting headers present', rl.headers.has('x-ratelimit-limit'), `limit ${rl.headers.get('x-ratelimit-limit')}`);

  // ---------- State machine and idempotency (15) ----------
  const key = randomUUID();
  const o1 = await newOrder(cust, rest.id, key);
  const o1b = await newOrder(cust, rest.id, key);
  check('State', 'order JSON has id, status, total', o1.status === 201 && o1.json.id && o1.json.status === 'PLACED' && typeof o1.json.total === 'number', JSON.stringify({ id: o1.json?.id, status: o1.json?.status, total: o1.json?.total }));
  check('State', 'same Idempotency-Key -> same order', o1b.json?.id === o1.json.id, `${o1b.status}`);
  const conc = await Promise.all(Array.from({ length: 5 }, () => newOrder(cust, rest.id, 'conc-' + key)));
  check('State', '5 concurrent retries -> one order', new Set(conc.map((x) => x.json?.id)).size === 1, `statuses ${conc.map((x) => x.status)}`);
  const reuse = await call('POST', '/api/orders', cust.token, { restaurant_id: rest.id, items: [{ name: 'Other', quantity: 2, price: 50 }] }, { 'idempotency-key': key });
  check('State', 'same key, different body -> 409', reuse.status === 409, reuse.json?.error?.code);
  const orderId = o1.json.id;
  const early = await call('POST', `/api/orders/${orderId}/status`, rest.token, { status: 'ACCEPTED' });
  check('Payment', 'accept before payment -> 409 PAYMENT_REQUIRED', early.status === 409 && early.json?.error?.code === 'PAYMENT_REQUIRED', early.json?.error?.code);
  const illegal = await call('POST', `/api/orders/${orderId}/status`, rest.token, { status: 'DELIVERED' });
  check('State', 'illegal transition PLACED->DELIVERED rejected', illegal.status === 409 || illegal.status === 403, `${illegal.status} ${illegal.json?.error?.code}`);
  const peek = await call('GET', `/api/orders/${orderId}`, other.token);
  check('API', "other customer can't read the order", peek.status === 404, `${peek.status}`);

  // ---------- Payment webhook (10) ----------
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount: o1.json.total } });
  const forged = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` });
  check('Payment', 'forged signature -> 401', forged.status === 401, forged.json?.error?.code);
  const stale = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(raw, Math.floor(Date.now() / 1000) - 3600) });
  check('Payment', 'replayed (1 h old) event -> 401', stale.status === 401, stale.json?.error?.code);
  const tampered = await call('POST', '/api/payments/webhook', undefined, raw.replace('"amount":199', '"amount":1'), { 'x-signature': sign(raw) });
  check('Payment', 'body changed after signing -> 401', tampered.status === 401, tampered.json?.error?.code);
  const ok = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(raw) });
  check('Payment', 'valid webhook marks order paid', ok.status === 200 && ok.json?.paid === true, JSON.stringify(ok.json));
  const dup = await call('POST', '/api/payments/webhook', undefined, raw, { 'x-signature': sign(raw) });
  check('Payment', 'duplicate delivery processed once', dup.status === 200 && dup.json?.duplicate === true && dup.json?.paid === false, JSON.stringify(dup.json));

  // Cancellation rule: customer can't cancel after the restaurant accepts.
  const acc = await call('POST', `/api/orders/${orderId}/status`, rest.token, { status: 'ACCEPTED' });
  check('State', 'restaurant accepts after payment', acc.status === 200 && acc.json?.status === 'ACCEPTED', `${acc.status}`);
  const lateCancel = await call('POST', `/api/orders/${orderId}/status`, cust.token, { status: 'CANCELLED' });
  check('State', 'customer cannot cancel after ACCEPTED', lateCancel.status === 403 || lateCancel.status === 409, `${lateCancel.status} ${lateCancel.json?.error?.code}`);

  // ---------- Location store: offline after 60 s silence (runs in parallel) ----------
  const offlineCheck = (async () => {
    const p = randomPoint();
    const b = await actors({ riders: 1, restaurants: 1, customers: 1 }, p);
    const [rd] = b.json.riders; const rs = b.json.restaurants[0]; const cu = b.json.customers[0];
    await call('POST', `/api/riders/${rd.id}/location`, rd.token, p);
    await sleep(66_000); // silent for more than 60 s
    const o = await newOrder(cu, rs.id);
    await pay(o.json.id, o.json.total);
    await call('POST', `/api/orders/${o.json.id}/status`, rs.token, { status: 'ACCEPTED' });
    await call('POST', `/api/orders/${o.json.id}/status`, rs.token, { status: 'READY' });
    await sleep(5000);
    const offers = await call('GET', `/api/riders/${rd.id}/offers`, rd.token);
    check('Location', 'rider silent 66 s gets no offer (offline)', offers.status === 200 && offers.json.offers.length === 0, `${offers.json?.offers?.length} offers`);
    // Ping again: back online, offered on the next tick.
    await call('POST', `/api/riders/${rd.id}/location`, rd.token, p);
    await sleep(4000);
    const back = await call('GET', `/api/riders/${rd.id}/offers`, rd.token);
    check('Location', 'rider pings again -> online and offered', back.json?.offers?.length === 1, `${back.json?.offers?.length} offers`);
  })();

  // ---------- Dispatch + realtime (main flow) ----------
  // Keep both riders pinging every 5 s next to the restaurant, as the brief describes.
  const restLoc = near;
  let pinging = true;
  const pinger = (async () => {
    while (pinging) {
      await Promise.all([r1, r2].map((r) => call('POST', `/api/riders/${r.id}/location`, r.token, restLoc)));
      await sleep(5000);
    }
  })();
  const sse = track(orderId, cust.token);
  await sleep(1000);
  const readyAt = Date.now();
  await call('POST', `/api/orders/${orderId}/status`, rest.token, { status: 'READY' });

  // Wait for the first offer and find which rider got it.
  let first; let firstRider;
  for (let i = 0; i < 20 && !first; i++) {
    for (const r of [r1, r2]) {
      const off = await call('GET', `/api/riders/${r.id}/offers`, r.token);
      const f = off.json?.offers?.find((x) => x.order_id === orderId);
      if (f) { first = f; firstRider = r; break; }
    }
    if (!first) await sleep(500);
  }
  check('Dispatch', 'READY order offered to a nearby rider within seconds', !!first, first ? `${((Date.now() - readyAt) / 1000).toFixed(1)} s, offer has offer_id+order_id: ${!!(first.offer_id && first.order_id)}` : 'no offer in 10 s');
  const secondRider = firstRider === r1 ? r2 : r1;

  // First rider ignores it; after 30 s it must move to the other rider, and a late accept must fail.
  await sleep(33_000);
  const late = await call('POST', `/api/riders/${firstRider.id}/offers/${first.offer_id}/accept`, firstRider.token);
  check('Dispatch', 'accept after 30 s -> 409 OFFER_EXPIRED', late.status === 409 && late.json?.error?.code === 'OFFER_EXPIRED', `${late.status} ${late.json?.error?.code}`);
  let second;
  for (let i = 0; i < 10 && !second; i++) {
    const off = await call('GET', `/api/riders/${secondRider.id}/offers`, secondRider.token);
    second = off.json?.offers?.find((x) => x.order_id === orderId);
    if (!second) await sleep(500);
  }
  check('Dispatch', 'expired offer moves to the next rider', !!second);
  // Both riders race to accept (the first one with its stale offer id): exactly one wins.
  const race = await Promise.all([
    call('POST', `/api/riders/${secondRider.id}/offers/${second?.offer_id}/accept`, secondRider.token),
    call('POST', `/api/riders/${firstRider.id}/offers/${first.offer_id}/accept`, firstRider.token),
  ]);
  check('Dispatch', 'parallel accepts: exactly one rider wins', race.filter((x) => x.status === 200).length === 1, race.map((x) => x.status).join(','));

  // Rider moves toward the customer; SSE should show location + ETA, then status changes.
  const order = (await call('GET', `/api/orders/${orderId}`, cust.token)).json;
  await call('POST', `/api/orders/${orderId}/status`, secondRider.token, { status: 'PICKED_UP' });
  pinging = false; await pinger;
  const steps = 4;
  for (let i = 1; i <= steps; i++) {
    const f = i / steps;
    const p = { lat: order.pickup.lat + (order.dropoff.lat - order.pickup.lat) * f * 0.9, lng: order.pickup.lng + (order.dropoff.lng - order.pickup.lng) * f * 0.9 };
    await call('POST', `/api/riders/${secondRider.id}/location`, secondRider.token, p);
    await sleep(1500);
  }
  await call('POST', `/api/orders/${orderId}/status`, secondRider.token, { status: 'DELIVERED' });
  await sleep(2000);
  await sse.stop();
  const ev = sse.events;
  const kinds = ev.map((e) => e.event);
  check('Realtime', 'SSE opens with a snapshot', ev.status === 200 && kinds[0] === 'snapshot', `http ${ev.status}, first ${kinds[0]}`);
  const statuses = ev.filter((e) => e.event === 'status').map((e) => e.data.status);
  check('Realtime', 'status events READY..DELIVERED arrive', ['READY', 'PICKED_UP', 'DELIVERED'].every((s) => statuses.includes(s)), statuses.join('>'));
  const locs = ev.filter((e) => e.event === 'location');
  check('Realtime', 'rider location events arrive', locs.length >= steps, `${locs.length} location events`);
  const etas = ev.filter((e) => e.event === 'eta').map((e) => e.data.eta_seconds ?? e.data.eta?.eta_seconds);
  const falling = etas.length >= 2 && etas[etas.length - 1] < etas[0];
  check('Realtime', 'ETA updates and falls as rider approaches', falling, `eta_seconds: ${etas.join(', ')}`);

  // ---------- AI support (10) ----------
  const support = async (q, id, tok) => { const t0 = Date.now(); const r = await call('POST', '/api/support/ask', tok, { question: q, order_id: id }); return { ...r, ms: Date.now() - t0 }; };
  const where = await support('Where is my order?', orderId, cust.token);
  check('AI', '"where is my order" grounded in real status', where.status === 200 && where.json?.facts?.status === 'DELIVERED' && /deliver/i.test(where.json?.answer ?? ''), `source=${where.json?.source} ${where.ms} ms: "${where.json?.answer}"`);
  check('AI', 'answer comes from Gemini via tool calls', where.json?.source === 'gemini' && where.json?.tool_calls?.length > 0, `source=${where.json?.source}, tools=${JSON.stringify(where.json?.tool_calls)}`);
  const o2 = await newOrder(cust, rest.id);
  const why = await support('Why is my order late?', o2.json.id, cust.token);
  check('AI', '"why is it late" uses real delay data', why.status === 200 && !!why.json?.facts?.delay?.reason, `source=${why.json?.source} reason=${why.json?.facts?.delay?.reason}: "${why.json?.answer}"`);
  const foreign = await support('Where is my order?', o2.json.id, other.token);
  check('AI', "can't ask about someone else's order", foreign.status === 404, `${foreign.status}`);
  const noAdmin = await call('POST', '/api/eval/actors', undefined, { admins: 1, near });
  check('Auth', 'eval hook refuses to create an admin without the secret', noAdmin.status === 403, `${noAdmin.status}`);
  if (admin) {
    const delays = await call('GET', '/api/admin/delays', admin.token);
    check('AI', 'ops delay classification report', delays.status === 200 && !!delays.json?.counts, JSON.stringify(delays.json?.counts));
  } else console.log('SKIP  [AI] ops delay classification report  -- set EVAL_ADMIN_SECRET to run it');

  await offlineCheck;

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) { console.log('Failed:'); for (const f of failed) console.log(`  [${f.area}] ${f.name} -- ${f.detail}`); }
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
