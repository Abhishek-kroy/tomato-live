# Tomato Live

Order dispatch and live tracking backend for a food-delivery city doing 50,000 orders a day.
When food is ready, the nearest free rider gets an offer within about a second. No order ever goes to two
riders, no rider carries more than their capacity, and customers watch the rider move live with an ETA.

- **Design and the reasoning behind it:** [ARCHITECTURE.md](ARCHITECTURE.md) (with industry and research sources)
- **API docs (OpenAPI):** `/docs` on the running server

## What's inside

| Requirement | How |
|---|---|
| M1 Auth and roles | JWT with `customer` / `restaurant` / `rider` / `admin`; Zod validation; one error format `{"error": {"code", "message", "details"}}` |
| M2 State machine | `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` plus cancellation rules; each change is a guarded SQL update; `Idempotency-Key` on order creation |
| M3 Rider locations | Redis GEO + last-seen sorted set, no database write per ping; riders silent for 60 s go offline |
| M4 Dispatch | Queue-driven worker; batched min-cost matching (Hungarian algorithm) every second; 30 s offers; database-enforced: never two riders per order, never over capacity |
| M5 Live tracking | SSE stream with status, location and ETA events; ETA = physics estimate + learned correction |
| M6 Payments | Stripe-style signed webhook; forged, stale and duplicate events rejected; orders can be accepted only once paid |
| M7 AI support | Gemini function calling over real order data, multi-key failover, grounded fallback when AI is unavailable; delay classifier for ops |
| G1 / G2 | Integration tests for dispatch races; simulator with 100 moving riders |
| Bonus | Order batching, surge-aware radius (H3), Redis-backed rate limiting |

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
| `EVAL_HOOKS_ENABLED` | `true` turns on `POST /api/eval/actors` |
| `GEMINI_API_KEYS` | Comma-separated keys; empty means the grounded fallback answers |
| `PROCESS_ROLE` | `all` (default), or `api` / `worker` to scale them separately |

## Test

```bash
npm test                    # 42 tests against real Postgres + Redis
npm run simulate            # 100 moving riders, 200 orders against a running server
```

Tests use `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5433/tomato_test`) and
Redis database 1. The simulator reads `BASE_URL`, `RIDERS`, `ORDERS`, `DURATION_SEC`; it exits non-zero if
it sees a double assignment or a rider over capacity. The graders' scenario:

```bash
BASE_URL=http://localhost:3000 RIDERS=100 ORDERS=300 DURATION_SEC=120 npm run simulate
```

Local result: 300/300 assigned, 0 double assignments, 0 over capacity, 0.67 s average from READY to an
accepted rider.

## API

All routes except the webhook, registration and test hooks need `Authorization: Bearer <token>`.

| Method | Path | Who |
|---|---|---|
| POST | `/api/auth/register` | anyone: create a customer, restaurant or rider |
| POST | `/api/orders` (header `Idempotency-Key`) | customer |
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
| `eta` | after each ping: `eta_seconds`, `eta_at`, `leg` (`waiting` / `to_restaurant` / `to_customer`) |

A `: heartbeat` comment every 15 s keeps proxies from closing the stream; it closes after `DELIVERED` or `CANCELLED`.

### Errors

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move an order from PLACED to DELIVERED", "details": { "from": "PLACED", "to": "DELIVERED" } } }
```

Common codes: `VALIDATION_ERROR` 400, `UNAUTHORIZED` 401, `SIGNATURE_*` 401, `FORBIDDEN` 403, `NOT_FOUND` 404,
`INVALID_TRANSITION` / `PAYMENT_REQUIRED` / `IDEMPOTENCY_KEY_REUSED` / `OFFER_EXPIRED` / `RIDER_AT_CAPACITY` /
`ALREADY_ASSIGNED` 409, `RATE_LIMITED` 429.

## Deploy (Railway)

1. New project → deploy this GitHub repo; add **PostgreSQL** and **Redis** to the project.
2. Service variables: `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `REDIS_URL=${{Redis.REDIS_URL}}`,
   `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_HOOKS_ENABLED=true`, `GEMINI_API_KEYS`, `NODE_ENV=production`.
3. Railway detects Node and runs `npm run build` then `npm start`; set the health check path to `/health`.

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
  support/           Gemini loop, key pool, tools, delay classifier
  actors/            registration and the eval hook
migrations/          SQL, applied in order on start
scripts/simulate.ts  load simulator
tests/               integration and unit tests
```
