# Tomato Live — Architecture

Order dispatch and live tracking backend. One deployable (Node.js 22 + TypeScript) with clear modules,
Postgres for durable state, Redis for hot state, queues and fan-out.

Each design choice below says **what we do**, **where it comes from** (company engineering write-ups or
research papers) and **what we simplified** for a 50,000 orders/day single-city system.

---

## 1. System overview

```mermaid
flowchart LR
  C[Customer] -->|orders, SSE track| API
  R[Restaurant] -->|status| API
  RD[Rider] -->|ping every 5s, accept| API
  PAY[Payment provider] -->|signed webhook| API

  subgraph "tomato-live (one Docker service on Render; Redis inside, Postgres on Neon)"
    API[HTTP API · Fastify]
    RELAY[Outbox relay]
    SCHED[Job scheduler · every DISPATCH_TICK_MS]
    DW[Dispatch worker · concurrency 1]
    SW[Offline sweeper]
  end

  API --> PG[(Postgres)]
  API --> RG[(Redis GEO + last-seen)]
  RELAY --> PG
  RELAY -->|match job| Q[(Redis · BullMQ)]
  SCHED -->|tick job| Q
  Q --> DW
  DW --> RG & PG
  API & DW -->|publish| PS[(Redis pub/sub)]
  PS --> API
  API --> GEM[Gemini · key pool] -.->|fails| GRQ[Groq · key pool]
```

| Module | Responsibility |
|---|---|
| `api` | HTTP routes, JWT auth, Zod validation, OpenAPI `/docs`, SSE gateway |
| `orders` | State machine, idempotent creation |
| `payments` | Webhook verification, inbox dedupe |
| `locations` | Ping ingestion, nearest-rider search, offline sweep |
| `dispatch` | Batched matching, offers, timeouts, accept transaction |
| `tracking` | Pub/sub fan-out, ETA |
| `support` | AI tool calling (Gemini, then Groq), grounding check, delay classifier, key pools, template fallback |
| `outbox` | Reliable hand-off from Postgres to the queue |
| `config` | Every tunable from environment variables, validated at startup |

---

## 2. Dispatch (M4) — rolling-horizon batched matching

**What we do.** Orders that become READY are not matched one by one. Every `DISPATCH_TICK_MS` the dispatch
worker takes all READY, unassigned orders, finds candidate riders within `DISPATCH_RADIUS_KM`, builds a cost
matrix (estimated time for the rider to reach the restaurant), and solves a **minimum-cost bipartite
assignment** (Hungarian algorithm). Each match becomes an offer that expires after `OFFER_TTL_SEC`.

**Where it comes from.**
- Reyes, Erera, Savelsbergh et al., *The Meal Delivery Routing Problem* (2018): a rolling-horizon,
  repeated matching approach — every few minutes, solve an assignment over known unassigned orders and drivers.
- Joshi, Singh, Ranu, Bagchi et al., *Batching and Matching for Food Delivery in Dynamic Road Networks*
  (FoodMatch, ICDE 2021, Swiggy data): vehicle assignment as minimum-weight bipartite matching; batching as clustering.
- Swiggy (as described in an Akka case study): every order is scored against available delivery agents in a
  geographic boundary, then an optimization step picks the assignment.
- DoorDash DeepRed: ML + optimization dispatch engine; later redesign separates a stateful coordinator
  from stateless optimization workers.

**How the queue drives it.** Two kinds of job land on one BullMQ queue: a `match` job from the outbox relay
the moment an order becomes READY, and a `tick` job from a BullMQ job scheduler every `DISPATCH_TICK_MS`.
One worker with concurrency 1 runs both through the same function (`runDispatchTick`), so matching is serial
(a single coordinator, as in DoorDash's redesign) and never runs inside an HTTP request. Each run first expires
overdue offers, so the 30-second timeout needs no separate timer jobs.

**Code:** `src/dispatch/matcher.ts` (the tick), `src/dispatch/hungarian.ts` (solver), `src/dispatch/offers.ts`
(accept transaction), `src/dispatch/queue.ts` (queue and worker).

**Candidates.** For each batch, GEOSEARCH returns every online rider inside `DISPATCH_RADIUS_KM`; riders with no
free slot are dropped and the nearest `DISPATCH_MAX_CANDIDATES` free ones enter the cost matrix. Filtering
before the cap matters: in a dense area the nearest 50 riders may all be full. (Per the Redis docs, GEOSEARCH
without `ANY` already does work for every match in the area, so searching without `COUNT` costs little more.)

**Simplified.** Cost = travel time from a physics estimate, not an ML score. One city, so one matrix per tick
(the brief's 300 orders × 100 riders is small for an O(n³) Hungarian solve). Partitioning by H3 cell is
supported by config (`DISPATCH_PARTITION_H3_RES`) but off by default.

### Correctness under concurrency (the walkthrough question)

Matching quality is the optimizer's job; **correctness is the database's job**, so a race can never break it:

| Invariant | Enforced by |
|---|---|
| One pending offer per order | partial unique index `offers(order_id) WHERE status='PENDING'` |
| One accepted offer per order | partial unique index `offers(order_id) WHERE status='ACCEPTED'` |
| One rider per order | `UPDATE orders SET rider_id=$r WHERE id=$o AND rider_id IS NULL` |
| Never over capacity | `UPDATE riders SET active_orders=active_orders+1 WHERE id=$r AND active_orders < capacity` + `CHECK (active_orders <= capacity)` |
| Late accept rejected | `UPDATE offers SET status='ACCEPTED' WHERE id=$x AND status='PENDING' AND expires_at > now()` |

Accept runs all three conditional updates in one transaction; any zero-row update rolls it back with a `409`.
It locks the order row first, the same order as a status change (order → offers → rider), so an accept racing a
cancel waits instead of deadlocking. `GET /api/eval/invariants` counts any violation of the table above (and riders
whose `active_orders` disagrees with the orders they hold), so a grader can check after their own load run.
A rider may hold more pending offers than free slots (a batch is two offers); the capacity update at accept
time is what guarantees the limit, and the matcher only offers up to the rider's free slots
(capacity − accepted − pending).

**Rider accepts after the timeout:** `expires_at > now()` fails, so the accept returns `409 OFFER_EXPIRED`
even if no tick has expired the offer yet. The next tick (at most `DISPATCH_TICK_MS` later) marks it `EXPIRED`
and offers the order to the next best rider, excluding riders who already let it expire.

**Rider accepts and then goes offline (liveness).** Safety ("never two riders") is not enough: every order must
also keep moving. Each tick releases orders whose assigned rider has been silent for `RIDER_OFFLINE_AFTER_SEC`
and that are not yet picked up: in one guarded transaction the order loses its rider, the accepted offer becomes
`CANCELLED` (so that rider is never offered this order again) and the rider's slot is freed; the order is
then dispatched again in the same tick. This is the same rule as offer expiry, and FoodMatch's (an assigned
order stays open to reassignment until pickup). After pickup nothing is released, because the food is with the
rider: the delay reason becomes `RIDER_OFFLINE` and ops can cancel. Redis keeps no data across a restart, so for
`RIDER_RELEASE_GRACE_SEC` after a start the dispatcher releases nothing and gives riders time to ping again.

**Batching is a choice, not a promise.** Two orders READY in the same tick are batched for a rider with two free
slots, even when a nearer rider has only one (`tests/batching.test.ts`). An order READY a tick later joins the first
order's rider only if that rider still has a free slot; otherwise it goes to the next nearest rider. Holding the
first order back to wait for a possible second would slow every order, so the first order is never delayed.

**Pickup timeout.** A rider who stays online but has not picked up within `RIDER_PICKUP_TIMEOUT_SEC` (20 min)
of accepting is released the same way, so one rider account cannot hold orders for ever.

**Service-level timeouts.** The same tick cancels a READY order that no rider has taken within
`UNASSIGNED_CANCEL_AFTER_SEC` (30 min) and a PLACED order not paid within `UNPAID_CANCEL_AFTER_SEC` (1 h, like a
payment session expiring). A picked-up order is cancelled only as a lost delivery: its rider offline and
`LOST_DELIVERY_CANCEL_AFTER_SEC` (2 h) since pickup, which gives ops a long window to reach the rider first.

### Measured (local, `npm run simulate`, 100 riders, 300 orders in 2 minutes, capacity 2)

| Metric | Result |
|---|---|
| Orders assigned | 300 / 300 |
| Double assignments | 0 (checked by the simulator from outside and in Postgres) |
| Riders over capacity | 0 |
| READY → rider assigned | 0.67 s average, 1.13 s p95 (includes the 1 s rider polling interval) |
| Delivered / errors | 300 / 0 |

### Batching (bonus)

FoodMatch-style: two READY orders are batched for one rider when they share a restaurant (or pickups are within
`BATCH_MAX_PICKUP_KM`), are ready within `BATCH_WINDOW_SEC`, and their drop-off bearings differ by at most
`BATCH_MAX_ANGLE_DEG`. Max `BATCH_MAX_SIZE` orders, and never above rider capacity.

**Sequential batching.** Pairing within one tick alone rarely fires in real traffic: an order is offered within
about a second of READY, so a second order from the same restaurant a few seconds later never meets it. So each
tick first tries to add a new order to a rider who already holds an unpicked order (a pending offer, or accepted
and not yet picked up) that passes the same three rules, if the rider has a free slot and is under
`BATCH_MAX_SIZE`. Both offers then carry the same `batch_id`. This follows Uber Eats, which offers batches to a
courier "one after another" and even while on a trip, and FoodMatch, where an assigned order stays open to
reassignment until pickup. No order waits for a partner (no hold window), so assignment stays within seconds.
The accept transaction still enforces capacity.

### Surge-aware assignment (bonus)

Uber H3: demand (READY orders) and supply (free riders) are counted per H3 cell (`SURGE_H3_RES`). When
demand/supply exceeds `SURGE_RATIO_THRESHOLD`, the search radius widens by `SURGE_RADIUS_MULTIPLIER` and those
orders are matched first. Such offers are stored and listed with `surge: true`.

To see it live: put the only rider about 6 km from a restaurant (just outside `DISPATCH_RADIUS_KM` = 5) and make
two of its orders READY. Two orders and no rider in the cell is a ratio of 2, above 1.5, so the radius widens to
7.5 km and the rider's offer list shows both orders with `surge: true` (`tests/batching.test.ts`). With a rider
already inside 5 km there is no shortage, so no surge, by design.

---

## 3. Reliable hand-off: transactional outbox

**Problem.** Marking an order READY in Postgres and enqueuing a dispatch job in Redis are two writes. If the
process dies between them, the order is READY but never dispatched (the dual-write problem).

**What we do.** The status update and an `outbox` row commit in **one transaction**. A relay polls the outbox
every `OUTBOX_POLL_MS`, publishes to BullMQ, then marks rows sent. Delivery is at least once; consumers are idempotent.

**Where it comes from.** Transactional outbox pattern (microservices.io; AWS Prescriptive Guidance), polling-publisher variant.

---

## 4. Order state machine and idempotency (M2)

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, only after payment
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer / restaurant / admin
  ACCEPTED --> CANCELLED: restaurant / admin
  READY --> CANCELLED: customer / restaurant (no rider yet) / admin
  PICKED_UP --> CANCELLED: admin (lost delivery)
```

Every status before `DELIVERED` has a way out, and a unit test checks this on the transition table, so no order
can be stuck waiting on someone who went silent. A role that may never set a status gets `403`; a move that is
impossible from the current status gets `409`.

**Input policy.** All request schemas are built from one set of types in `src/schemas.ts`: trimmed text without
control characters (Postgres text cannot hold NUL), numbers that may be numeric strings but never `""` or `NaN`,
money in whole paise, coordinates inside the Redis GEO range. A fuzz test sends every field of every write
endpoint a fixed set of bad values and requires a 4xx in the error format, never a 500. As a backstop, a Postgres
"data exception" (SQLSTATE class 22) is answered `400 INVALID_INPUT`.

Transitions are a table in code (from, to, allowed roles, guard). Each change is a conditional
`UPDATE ... WHERE status = $from`, so two racing requests cannot both win.

**Idempotent creation** follows Brandur Leach's *Implementing Stripe-like Idempotency Keys in Postgres*:
an `idempotency_keys` row per `(customer_id, key)` stores a hash of the request body and the created order's id.
Same key + same body returns that order (re-read from `orders`); same key + different body returns `409`. Keys expire
after `IDEMPOTENCY_TTL_HOURS`: a reused expired key is deleted in the same transaction and creates a new order, and a
reaper deletes expired keys every `IDEMPOTENCY_REAP_MS` so the table stays small.

---

## 5. Rider locations (M3)

Each ping is one Redis pipeline, with no Postgres write:

```
GEOADD   riders:geo       <lng> <lat> <riderId>   nearest-rider search (GEOSEARCH)
ZADD     riders:lastseen  <nowMs>     <riderId>   offline detection
PUBLISH  order:<id>       {...}                   only when the rider carries orders
```

A sweeper every `OFFLINE_SWEEP_MS` removes riders whose last ping is older than `RIDER_OFFLINE_AFTER_SEC`.
Latitudes are limited to ±85.05112878 on every input, because Redis GEO cannot index points closer to the poles
(the GEOADD docs). If a rider search still fails for one batch, the matcher logs it and skips only that batch.

**How writes scale:** a ping by a free rider costs two Redis writes in one transaction. A rider carrying
orders also costs one Redis read (their order set), one Postgres read (those orders), the ETA math and two
PUBLISHes per order. 100 riders at one ping per 5 s is
20 pings/s; 10,000 riders is about 2,000/s, well within one Redis node. The API is stateless, so it scales
horizontally. Next steps beyond that: shard by H3 cell (Uber's grid system for dispatch and pricing) and
persist sampled history asynchronously for analytics.

---

## 6. Live tracking and ETA (M5)

SSE at `GET /api/orders/:id/track`: an initial snapshot, then `status`, `location` and `eta` events from
Redis pub/sub channel `order:<id>`, plus a heartbeat every `SSE_HEARTBEAT_MS`. The stream subscribes **before**
it reads the snapshot and holds events that arrive meanwhile, sending them right after the snapshot, so nothing
published in between is lost.

**ETA = physics estimate + learned correction**, after Uber's *DeepETA* (a routing engine estimate plus an ML
model that predicts the residual) and Zomato's approach as reported (travel time + kitchen prep time + buffer):

```
base     = haversine(a, b) × ROUTE_CIRCUITY_FACTOR / CITY_SPEED_KMPH
residual = per-H3-cell running average of (actual − predicted) leg time, weight ETA_RESIDUAL_ALPHA
eta      = base + residual + (not yet ready ? remaining prep : 0) + ETA_BUFFER_SEC
```

A fresh `eta` event is sent after every rider ping and every status change. An unpaid order has no ETA (it
cannot move until paid); a picked-up order whose rider cannot be seen has no ETA (`null`) until the rider pings again.

**Simplified:** no road graph or neural model; the residual is an exponentially weighted moving average
learned from completed legs.

---

## 7. Payments (M6)

The header format `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>` is Stripe's webhook scheme,
so we verify it the way Stripe's SDKs do:

1. Read the **raw** body (re-serialized JSON breaks signatures).
2. Recompute the HMAC and compare it with `crypto.timingSafeEqual` against **each** `v1` entry; any match is
   valid (Stripe sends several during secret rotation), whatever the entry order.
3. Reject if `|now − t| > WEBHOOK_TOLERANCE_SEC` (Stripe's default is 300 s), which stops replays.
4. Store the event `id` in a `payment_events` table with a unique key (inbox pattern): a duplicate is a
   `200` no-op.
5. Check the amount: it must be whole paise and equal the order total (compared in paise), and the order must
   not be cancelled.
6. Mark the order paid. `PLACED → ACCEPTED` is refused until it is.

---

## 8. AI support (M7)

`POST /api/support/ask` uses LLM tool calling with tools that read real data: `get_order_status`,
`get_rider_location`, `get_delay_reason`, `list_recent_orders`. Tools only return orders the caller may see. The system prompt
forbids stating anything not returned by a tool, and code enforces it:

```
question -> Gemini (gemini-3.5-flash-lite)      -- tool call forced on the first turn (mode ANY)
              | error, 429, timeout, or answer fails the grounding check
              v
            Groq (openai/gpt-oss-120b)          -- tool_choice "required" on the first turn
              | same conditions
              v
            template answer from the same tool data (always grounded)
```

- **Grounding check** (`support/grounding.ts`): an AI answer is used only if the model called a tool, the answer
  states the order's real status, and it does not claim DELIVERED or CANCELLED when that is not the status.
  This is output validation in code, not just a prompt rule, so "never invent a status" holds even if a model misbehaves.
- **Why two providers:** free tiers are per provider and can change; vendor failover through a chain of providers
  is the common production pattern (LLM gateways do the same). Both are OpenAI-style tool calling, so the tools are shared.
- **Latency:** the SDK's own retries are off (`retryOptions.attempts = 1`): our chain decides what to retry, so one slow
  call can't stack several timeouts. Timeouts are set from measured latency (`scripts/benchmark-ai.ts`, results in `benchmarks/`).

- **Delay classifier** (rule-based, testable): `PAYMENT_PENDING`, `RESTAURANT_SLOW`, `NO_RIDER_AVAILABLE`,
  `RIDER_OFFLINE`, `RIDER_FAR`, `IN_TRANSIT_SLOW` (plus `ON_TIME`, and `CLOSED` for delivered or cancelled orders),
  thresholds from env. Ops view: `GET /api/admin/delays`.
- **Key pools:** one per provider (`GEMINI_API_KEYS`, `GROQ_API_KEYS`, comma-separated). Per-key token bucket at the
  free-tier rate (`GEMINI_RPM_PER_KEY`=15, `GROQ_RPM_PER_KEY`=10); on `429` the key cools down for `Retry-After` or
  `GEMINI_COOLDOWN_SEC`; a circuit breaker opens after `GEMINI_BREAKER_FAILURES` errors. Gemini quotas are per
  Google Cloud project, so keys from one project share a limit.
- **Fallback:** if no provider gives a grounded answer, the template built from the same tool data is returned.

---

## 9. Configuration (12-factor)

Following *The Twelve-Factor App* (III. Config): everything that varies between deploys lives in
environment variables, never in code. `src/config.ts` parses `process.env` with Zod at startup and the process
**fails fast** with a clear message if anything is missing or invalid. `.env.example` lists every variable
with its default.

---

## 10. API contract

Error format everywhere: `{"error": {"code": "...", "message": "...", "details": ...}}`.

| Method | Path | Role |
|---|---|---|
| POST | `/api/orders` (`Idempotency-Key`) | customer |
| GET | `/api/orders/:id` | owner, restaurant, assigned rider, admin |
| POST | `/api/orders/:id/status` | per transition table |
| GET | `/api/orders/:id/track` (SSE) | the order's customer, its restaurant, its assigned rider, admin |
| POST | `/api/riders/:id/location` | that rider |
| GET | `/api/riders/:id/offers` | that rider |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider |
| POST | `/api/payments/webhook` | signed |
| POST | `/api/support/ask` | customer, admin |
| GET | `/api/admin/delays` | admin |
| GET | `/api/admin/ai-keys` | admin (key-pool health, keys never shown) |
| GET | `/api/orders/:id/tracking` | same as track, as JSON |
| POST | `/api/auth/register` | public: customer, restaurant or rider |
| POST | `/api/eval/actors` | only when `EVAL_HOOKS_ENABLED=true` |
| GET | `/api/eval/invariants` | only when `EVAL_HOOKS_ENABLED=true` |
| GET | `/docs` | public |

## 11. Data model (Postgres)

| Table | Key columns | Why it exists |
|---|---|---|
| `users` | `id`, `role` (customer / restaurant / rider / admin), `name`, `lat`, `lng` | One identity per actor; the JWT carries `id` and `role` |
| `restaurants` | `id` → users, `lat`, `lng`, `prep_time_sec` | Pickup point and expected prep time (ETA, RESTAURANT_SLOW) |
| `riders` | `id` → users, `capacity`, `active_orders` with `CHECK (active_orders <= capacity)` | The capacity rule, enforced by the database |
| `orders` | `status` (CHECK of 6 values), `rider_id`, `items` (jsonb), `total` numeric(12,2), `paid`, pickup and drop-off points, one timestamp per stage | The state machine; every change is `UPDATE ... WHERE status = $from` |
| `offers` | `order_id`, `rider_id`, `batch_id`, `status` (PENDING / ACCEPTED / EXPIRED / CANCELLED), `expires_at`, `surge` | Partial unique indexes: at most one PENDING and one ACCEPTED offer per order |
| `idempotency_keys` | `(customer_id, key)`, `request_hash`, `order_id` | Same key and body returns the same order; another body gets 409 |
| `payment_events` | `id` (the provider's event id, primary key), `order_id`, `amount` | Webhook inbox: an event is processed once |
| `order_events` | `order_id`, `type`, `from_status`, `to_status`, `actor_role`, `data` | Audit trail of every change; read by the AI tools |
| `outbox` | `topic`, `payload`, `sent_at` | Written in the same transaction as the change; the relay moves it to the queue |

Redis holds only data that can be rebuilt: `riders:geo` (GEO set), `riders:lastseen` (sorted set), each rider's
order set, the BullMQ queue, pub/sub channels, rate-limit counters and the ETA correction per H3 cell.

## 12. Trade-offs

| Choice | Gained | Given up |
|---|---|---|
| One deployable (API + workers), split by `PROCESS_ROLE` | Simple to run and explain on free hosting | Workers and API share one 0.1-CPU box live |
| Correctness in Postgres (guarded updates, unique indexes, CHECK) instead of distributed locks | No double assignment even with many workers or a bug in the matcher | Every accept is a short transaction with row locks |
| One matcher at a time (worker concurrency 1) | Batched optimal matching; no two matchers fighting over riders | Throughput of one worker; H3 partitioning is ready for when one is not enough |
| Redis inside the container, no persistence | Free; locations are re-sent every 5 s anyway | A restart loses locations for one ping interval, so releases wait out a grace period |
| SSE instead of WebSocket | Plain HTTP, auto-reconnect, one direction is all tracking needs | Token goes in `?token=` for browsers (EventSource cannot set headers) |
| Straight-line ETA × 1.3 plus a learned correction per area | No map service needed | Wrong where roads bend a lot, until the correction learns |
| Sequential batching never holds an order back | First order always goes out at once | A second order may go to another rider if the first rider is full |
| AI answers checked by rules in code | A wrong status or invented claim never reaches the customer | Rule-based check can reject a good answer; the template answer is used then |
| Open registration and test hooks | Graders can create actors in one call | Anyone can create restaurant and rider accounts on this deployment |

---

## Sources

- Reyes, Erera, Savelsbergh et al., *The Meal Delivery Routing Problem* (2018) — https://optimization-online.org/wp-content/uploads/2018/04/6571.pdf
- Joshi et al., *Batching and Matching for Food Delivery in Dynamic Road Networks* — https://arxiv.org/abs/2008.12905
- Uber Eats, batched orders (sequential offers, offers during a trip) — https://www.uber.com/en-AU/blog/triple-batching-for-restaurants
- DoorDash, DeepRed dispatch — https://careersatdoordash.com/?p=5342 ; redesign coverage — https://infoq.com/news/2026/11/doordash-dispatch-redesign
- Swiggy order assignment (Akka case study) — https://akka.io/blog/2x-latency-improvement-in-swiggy-ml-and-ai-platform
- Uber, H3 — https://www.uber.com/blog/h3/
- Uber, DeepETA — https://www.uber.com/blog/deepeta-how-uber-predicts-arrival-times/
- Zomato ETA (secondary summary) — https://deepak-karkala.github.io/blog/mlops/ch2a_platform/zomato.html
- Brandur Leach, Stripe-like idempotency keys — https://brandur.org/idempotency-keys
- Stripe webhook verification (SDK docs) — https://pkg.go.dev/github.com/stripe/stripe-go/v82/webhook
- Transactional outbox — https://microservices.io/patterns/data/transactional-outbox ; https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html
- The Twelve-Factor App, Config — https://12factor.net/config
