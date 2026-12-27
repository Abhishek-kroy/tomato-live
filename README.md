# Tomato Live

Order dispatch and live tracking backend for a food-delivery city doing 50,000 orders a day.
When food is ready, the nearest free rider gets an offer within about a second. No order ever goes to two
riders, no rider carries more than their capacity, and customers watch the rider move live with an ETA.

- **Design and the reasoning behind it:** [ARCHITECTURE.md](ARCHITECTURE.md) (with industry and research sources)
- **API docs (OpenAPI):** `/docs` on the running server
- **Live:** https://tomato-live-d06d.onrender.com (docs at [`/docs`](https://tomato-live-d06d.onrender.com/docs))

> **Free hosting note:** the live app runs on Render's free plan, which sleeps after 15 minutes without traffic.
> The first request after a quiet spell can take up to about a minute while it wakes; everything after that is fast.

## What's inside

| Requirement | How |
|---|---|
| M1 Auth and roles | JWT with `customer` / `restaurant` / `rider` / `admin`; one input policy for every field (`src/schemas.ts`: no control or bidi characters, no empty-string numbers, money in rupees with at most 2 decimals, i.e. whole paise), fuzz-tested so no bad value is a 500; one error format `{"error": {"code", "message", "details"}}`, where `details` is present only when there is more to say (validation paths, transition from/to) |
| M2 State machine | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` plus cancellation rules that leave no order stuck (see [Cancellation](#cancellation)); each change is a guarded SQL update; `Idempotency-Key` required on order creation (400 `IDEMPOTENCY_KEY_MISSING` without it), keys expire after `IDEMPOTENCY_TTL_HOURS` |
| M3 Rider locations | Redis GEO + last-seen sorted set, no database write per ping; riders silent for 60 s go offline (found and removed in one atomic Lua script); latitudes limited to ±85.05° (the Redis GEO limit) |
| M4 Dispatch | Queue-driven worker; batched min-cost matching (Hungarian algorithm) every second; 30 s offers; an order whose rider goes offline before pickup goes back to dispatch; database-enforced: never two riders per order, never over capacity; `GET /api/eval/invariants` counts any violation |
| M5 Live tracking | SSE stream with status, location and ETA events (subscribes before the snapshot, so no event is lost); ETA = rider-assignment stage + physics estimate + learned correction |
| M6 Payments | Stripe-style signed webhook (valid if any `v1` matches); forged and stale events rejected, a duplicate event is processed once (`200`, `duplicate: true`, as Stripe recommends); the amount must equal the order total in whole paise (the total is the item sum unless given; a given total may not be below the item sum, so it can include fees) and a cancelled order cannot be paid; orders can be accepted only once paid |
| M7 AI support | Tool calling over real order data: Gemini first, Groq if Gemini fails, then a template built from the same data. Every AI answer must pass a grounding check (it called a tool and states the real status). Delay classifier for ops |
| G1 / G2 | Integration tests for dispatch races; simulator with 100 moving riders |
| Bonus | Order batching, including sequential batching (a new order joins a rider's unpicked one from the same place, same direction), surge-aware radius (H3; such offers carry `surge: true`), Redis-backed rate limiting keyed by verified user (else IP) |

## Feature status

| Feature | Status |
|---|---|
| M1 to M7 (auth, state machine, locations, dispatch, tracking, payments, AI support) | Done, working on the live link |
| G1 dispatch race tests, G2 simulator | Done (163 tests in CI; live simulator run in `benchmarks/`) |
| Bonus: batching, surge-aware radius, rate limiting | Done, working on the live link |
| Not built | Refund events on cancelling a paid order; road-network ETAs (ETA is straight-line × 1.3 plus a learned correction); admin approval for new restaurant and rider accounts; H3-partitioned matching is coded but off by default |

### See the bonus features live

`node scripts/bonus-demo.mjs https://tomato-live-d06d.onrender.com` shows, in about 40 requests:

- **surge and batching:** the only rider is 6 km away (outside the 5 km radius); two READY orders both reach that rider
  with `surge: true` and the same `batch_id`;
- **rate limiting:** 21 support questions in a minute from one user; the 21st gets `429 RATE_LIMITED` (the questions
  are empty, so the first 20 are cheap 400s and no AI call is made).

Output of a live run: [benchmarks/bonus-demo-live-2026-12-27.txt](benchmarks/bonus-demo-live-2026-12-27.txt).

## Test logins

There are no passwords: every caller uses a JWT. On the live link, get ready-made test accounts with tokens in one call:

```bash
curl -X POST https://tomato-live-d06d.onrender.com/api/eval/actors \
  -H 'content-type: application/json' \
  -d '{"riders": 2, "restaurants": 1, "customers": 1, "near": {"lat": 12.97, "lng": 77.59}, "rider_capacity": 2}'
```

It returns `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`; send a
token as `Authorization: Bearer <token>`. Single accounts (a self-registered rider may carry at most `MAX_SELF_REGISTER_CAPACITY` = 2): `POST /api/auth/register` with
`{"role": "customer" | "restaurant" | "rider", "name": "..."}`. Admins are never created from public calls: the same hook
creates them (`"admins": 1`) only with the `X-Eval-Admin-Secret` header, whose value is set on the server and not in
this repo (available to evaluators on request). The payment webhook secret for tests is `whsec_aiopen_r2_test`.

## Run locally

Needs Node.js 22+, Postgres 14+ and Redis 6.2+.

```bash
npm install
cp .env.example .env        # then set DATABASE_URL, REDIS_URL, JWT_SECRET
npm run dev                 # API + workers on http://localhost:3000, migrations run on start
```

Every setting is an environment variable, validated at startup; the full list with defaults is in
[.env.example](.env.example). The process refuses to start if a value is missing or invalid.

| Variable | Why it matters |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Postgres and Redis |
| `JWT_SECRET` | Signs tokens (16+ characters) |
| `WEBHOOK_SECRET` | Payment webhook secret (`whsec_aiopen_r2_test` for the graders' tests) |
| `EVAL_HOOKS_ENABLED` | `true` turns on `POST /api/eval/actors` (riders, restaurants, customers) and `GET /api/eval/invariants` |
| `EVAL_MAX_ACTORS` | Most actors of each kind one hook call may create (1000) |
| `EVAL_ADMIN_SECRET` | Optional. The hook also creates admins, but only for a caller sending this value in `X-Eval-Admin-Secret`; unset, it never does (an admin can read and cancel every order) |
| `MAX_DELIVERY_KM` | Furthest a delivery may be from its restaurant (25 km); a further one gets 400 |
| `OFFER_TTL_SEC`, `OFFER_RETRY_AFTER_SEC` | A rider has 30 s to accept; a rider who let an order's offer expire is skipped for it for 120 s, then retried, so no order is stranded; a rider released from an order (offline, or no pickup in time) is never offered that order again |
| `UNASSIGNED_CANCEL_AFTER_SEC`, `UNPAID_CANCEL_AFTER_SEC`, `STUCK_ACCEPTED_CANCEL_AFTER_SEC`, `LOST_DELIVERY_CANCEL_AFTER_SEC` | Cancel a READY order no rider took (30 min), an unpaid order (1 h), a paid order the restaurant never accepted or an accepted order never made READY (2 h), or a picked-up order whose rider has been offline since and is not delivered 2 h after pickup (a lost delivery); 0 turns a rule off |
| `SUPPORT_RATE_LIMIT_MAX` | Per-user limit per window on `POST /api/support/ask` (20/min), on top of the general 600/min, since each question may cost an LLM call |
| `RIDER_PICKUP_TIMEOUT_SEC` | An accepted order not picked up within this time (20 min) is released back to dispatch; 0 turns it off |
| `RIDER_OFFLINE_AFTER_SEC`, `RIDER_RELEASE_GRACE_SEC` | Silent this long means offline (60 s), which also releases an accepted order before pickup; after a restart (Redis starts empty) releases wait 60 s so riders can ping again |
| `IDEMPOTENCY_TTL_HOURS`, `IDEMPOTENCY_REAP_MS` | An order key is remembered for 24 h; expired keys are deleted every hour |
| `GEMINI_API_KEYS`, `GEMINI_MODEL` | Gemini keys (comma-separated) and model, default `gemini-3.5-flash-lite` |
| `GROQ_API_KEYS`, `GROQ_MODEL` | Groq keys and model, default `openai/gpt-oss-120b`. With no AI keys at all, the template answers |
| `PROCESS_ROLE` | `all` (default), or `api` / `worker` to scale them separately |

## Test

```bash
npm test                    # 163 tests against real Postgres + Redis (also run by GitHub Actions on every push)
npm run simulate            # 100 moving riders, 200 orders against a running server
node scripts/verify-live.mjs https://tomato-live-d06d.onrender.com   # every checklist row, against a live server
npx tsx scripts/benchmark-ai.ts   # each AI provider on every order status: latency + grounding, saved to benchmarks/
```

Tests use `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5433/tomato_test`) and
Redis database 1. The simulator reads `BASE_URL`, `RIDERS`, `ORDERS`, `DURATION_SEC`; it exits non-zero if
it sees a double assignment or a rider over capacity. The graders' scenario:

```bash
BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=300 DURATION_SEC=120 npm run simulate
```

Local result: 300/300 assigned, 0 double assignments, 0 over capacity, 0.67 s average from READY to an
accepted rider. Live (Render free plan, 0.1 CPU): 300/300 assigned and delivered, 0 double assignments, max 2 orders per rider,
0 errors, and `GET /api/eval/invariants` all 0 afterwards; raw output in [benchmarks/simulate-live-2026-12-27.txt](benchmarks/simulate-live-2026-12-27.txt).

## API

All routes except the webhook, registration and test hooks need `Authorization: Bearer <token>`.

| Method | Path | Who |
|---|---|---|
| POST | `/api/auth/register` | anyone: create a customer, restaurant or rider |
| POST | `/api/orders` (required header `Idempotency-Key`) | customer |
| GET | `/api/orders/:id` | the order's customer, restaurant, rider, or admin |
| POST | `/api/orders/:id/status` `{"status": "ACCEPTED"}` | per the state machine |
| GET | `/api/orders/:id/track` | **SSE** live tracking (see below) |
| GET | `/api/orders/:id/tracking` | the same state as one JSON response |
| POST | `/api/riders/:id/location` `{"lat", "lng"}` | that rider |
| GET | `/api/riders/:id/offers` | that rider |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider |
| POST | `/api/payments/webhook` | payment provider (signed) |
| POST | `/api/support/ask` `{"question", "order_id"?}` | customer, admin |
| GET | `/api/admin/delays` | admin |
| POST | `/api/eval/actors` | test hook, when `EVAL_HOOKS_ENABLED=true` |
| GET | `/api/eval/invariants` | test hook: counts of double assignments and capacity violations (all must be 0) |

Order body:

```json
{ "restaurant_id": "…", "items": [{ "name": "Masala dosa", "quantity": 2, "price": 120 }], "delivery": { "lat": 12.97, "lng": 77.59 } }
```

`delivery` is optional when the customer has an address (actors from the test hook do).

### Live tracking (SSE)

```bash
curl -N "http://localhost:3000/api/orders/<id>/track?token=<customer token>"
```

Browsers' `EventSource` cannot send headers, so the token may go in `?token=`; an `Authorization` header
also works. The stream sends:

| Event | Data |
|---|---|
| `snapshot` | on connect: `status`, `rider_id`, `rider_location`, `eta` |
| `status` | every status change, including rider assignment |
| `location` | each rider ping: `lat`, `lng` |
| `eta` | after each ping, each status change and each rider assignment or release: `eta_seconds`, `eta_at`, `leg` (`waiting_for_rider` / `waiting` / `to_restaurant` / `to_customer`); when the rider carrying the order goes offline, an `eta` with `eta_seconds: null` and `leg: "rider_offline"` |

A `: heartbeat` comment every 15 s keeps proxies from closing the stream; it closes after `DELIVERED` or `CANCELLED`.

### Cancellation

Every status before `DELIVERED` has a way out, so no order can be stuck:

| Status | Who can cancel |
|---|---|
| `PLACED` | customer, restaurant, admin |
| `ACCEPTED` | restaurant, admin |
| `READY` | customer and restaurant while no rider is assigned (`409 RIDER_ASSIGNED` after), admin always |
| `PICKED_UP` | admin only (a lost delivery) |

A rider who goes silent for `RIDER_OFFLINE_AFTER_SEC` after accepting, before pickup, is released: the order goes
back to dispatch and that rider is not offered it again. After pickup the food is with the rider, so the order is
not released; support answers and the delay report say `RIDER_OFFLINE`. A rider who keeps pinging but has not
picked up within `RIDER_PICKUP_TIMEOUT_SEC` (20 min) of accepting is released the same way, so no rider account
can hold orders for ever; a released rider is never offered that order again.

Once an order is delivered or cancelled, its tracking no longer shows the rider's location. A picked-up order whose
rider cannot be seen has no ETA (`eta: null`), and support answers say we lost contact with the rider.

Service-level timeouts close what nobody can complete: a READY order no rider takes within
`UNASSIGNED_CANCEL_AFTER_SEC` (30 min), an order not paid within `UNPAID_CANCEL_AFTER_SEC` (1 h) and an accepted order
not made READY within `STUCK_ACCEPTED_CANCEL_AFTER_SEC` (2 h) are cancelled,
and so is a lost delivery: picked up, rider offline, and not delivered `LOST_DELIVERY_CANCEL_AFTER_SEC` (2 h) after pickup.

### Errors

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move an order from PLACED to DELIVERED", "details": { "from": "PLACED", "to": "DELIVERED" } } }
```

Common codes: `VALIDATION_ERROR` / `INVALID_JSON` / `IDEMPOTENCY_KEY_MISSING` 400, `UNAUTHORIZED` 401, `SIGNATURE_*` 401, `FORBIDDEN` 403, `NOT_FOUND` 404,
`INVALID_TRANSITION` / `PAYMENT_REQUIRED` / `IDEMPOTENCY_KEY_REUSED` / `AMOUNT_MISMATCH` / `ORDER_CANCELLED` / `OFFER_EXPIRED` / `RIDER_AT_CAPACITY` /
`ALREADY_ASSIGNED` / `RIDER_ASSIGNED` 409, `PAYLOAD_TOO_LARGE` 413, `UNSUPPORTED_MEDIA_TYPE` 415 (a body not sent as JSON), `RATE_LIMITED` 429.
Checked in this order: a role that may never set that status gets 403 (a restaurant setting DELIVERED); a move no
role may make from the current status gets 409 `INVALID_TRANSITION` (PLACED → DELIVERED); a move other roles may
make from this status but yours may not gets 403 (a customer cancelling an ACCEPTED order, which only the
restaurant or an admin may cancel; see the cancellation table).

## AI usage log

- **Building:** I wrote this with Claude Code (Anthropic) as a pair programmer: I set the design and the rules
  (industry and research sources are in ARCHITECTURE.md), it drafted code and tests, and I reviewed each change
  before committing it in small steps.
- **Reviewing:** I ran two independent AI agents over 8 rounds against the public repo and the live link: a "blind
  judge" scoring against the brief, and a "black-box breaker" attacking the API with only its contract (concurrency
  histories, fuzzing, timing, prompt injection). Each real finding became a test first, then a fix. Examples: NUL bytes
  giving 500s, an order stuck when its rider went silent, a rider able to hold orders for ever, a rider location shown
  after delivery, an invented "lost rider" in an AI answer.
- **In the product:** Gemini (then Groq) answers `POST /api/support/ask` through tool calls over real order data; a
  grounding check in code rejects any answer that does not match the data, and a template answer is used instead.

## Deploy (Render + Neon, all free tiers)

The live app is one Docker container on Render (Frankfurt) with Postgres on Neon (Frankfurt, same region).
Redis runs inside the container (`docker-start.sh` starts it when `REDIS_URL` is unset) and keeps nothing
across a restart. It holds only hot state: rider locations (riders ping every 5 s, so they come back within
seconds), the queue (the 1 s tick re-reads every dispatchable order from Postgres, so no job is lost), pub/sub,
the ETA corrections (they start learning again), and each rider's set of carried orders, which is rebuilt from
Postgres at startup. Dispatch correctness depends only on Postgres.

1. **Neon:** create a project in AWS Europe Central 1 (Frankfurt) and copy the **direct** connection string
   (connection pooling off; the app keeps its own pool and runs migrations at startup).
2. **Render:** New → Web Service → this repo, language **Docker**, region **Frankfurt**, instance **Free**,
   health check path `/health`.
3. Environment: `DATABASE_URL` (Neon), `JWT_SECRET` (generate), `WEBHOOK_SECRET=whsec_aiopen_r2_test`,
   `EVAL_HOOKS_ENABLED=true`, `NODE_ENV=production`, `DATABASE_POOL_MAX=10`, `GEMINI_API_KEYS`, `GROQ_API_KEYS`.
4. Every push to `main` redeploys. Check with `node scripts/verify-live.mjs <url>`.

Free-tier limits that matter: Render sleeps after 15 min idle (about a minute to wake); Neon scales to zero after
5 min idle (wakes in under a second); Gemini 3.5 Flash-Lite allows 15 requests/min and 500/day, Groq gpt-oss-120b
10/min and 100/day, and support answers from the template when both are used up.

## Project layout

```
src/
  config.ts          every env variable, validated
  app.ts, main.ts    Fastify setup; process roles (api / worker / all)
  orders/            state machine, idempotent creation, routes
  payments/          webhook signature check and inbox
  locations/         Redis GEO store, offline sweeper
  dispatch/          matcher tick, Hungarian solver, offers/accept, queue
  outbox/            transactional outbox and relay
  tracking/          SSE route, pub/sub hub, ETA
  support/           AI providers (Gemini, Groq), key pools, grounding check, tools, delay classifier
  actors/            registration and the eval hook
migrations/          SQL, applied in order on start
scripts/simulate.ts  load simulator
tests/               integration and unit tests
```
