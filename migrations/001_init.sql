-- Users of every role. Riders and restaurants have extra rows below.
CREATE TABLE users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role        text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id             uuid PRIMARY KEY REFERENCES users(id),
  lat            double precision NOT NULL,
  lng            double precision NOT NULL,
  prep_time_sec  integer NOT NULL
);

-- active_orders counts orders a rider has accepted and not yet delivered.
-- The CHECK is the last line of defence for "never more than capacity".
CREATE TABLE riders (
  id             uuid PRIMARY KEY REFERENCES users(id),
  capacity       integer NOT NULL CHECK (capacity > 0),
  active_orders  integer NOT NULL DEFAULT 0,
  CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES users(id),
  restaurant_id  uuid NOT NULL REFERENCES restaurants(id),
  rider_id       uuid REFERENCES riders(id),
  status         text NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  items          jsonb NOT NULL,
  total          numeric(12, 2) NOT NULL CHECK (total >= 0),
  paid           boolean NOT NULL DEFAULT false,
  pickup_lat     double precision NOT NULL,
  pickup_lng     double precision NOT NULL,
  dropoff_lat    double precision NOT NULL,
  dropoff_lng    double precision NOT NULL,
  cancel_reason  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  accepted_at    timestamptz,
  ready_at       timestamptz,
  assigned_at    timestamptz,
  picked_up_at   timestamptz,
  delivered_at   timestamptz,
  cancelled_at   timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX orders_dispatchable ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX orders_rider ON orders (rider_id) WHERE rider_id IS NOT NULL;

-- Audit trail of every transition; also feeds the AI support tools.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_role  text,
  actor_id    uuid,
  data        jsonb,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order ON order_events (order_id, at);

-- Stripe-style idempotency keys (Brandur Leach, "Implementing Stripe-like Idempotency Keys in Postgres").
CREATE TABLE idempotency_keys (
  customer_id   uuid NOT NULL REFERENCES users(id),
  key           text NOT NULL,
  request_hash  text NOT NULL,
  order_id      uuid REFERENCES orders(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)
);

-- One row per offer of one order to one rider. A batch is several offers with the same batch_id.
CREATE TABLE offers (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES orders(id),
  rider_id      uuid NOT NULL REFERENCES riders(id),
  batch_id      uuid,
  status        text NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  responded_at  timestamptz
);
-- At most one live offer per order, and at most one accepted offer per order: no double assignment.
CREATE UNIQUE INDEX offers_one_pending_per_order  ON offers (order_id) WHERE status = 'PENDING';
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';
CREATE INDEX offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_order ON offers (order_id);

-- Inbox for payment webhooks: the event id is the idempotency key.
CREATE TABLE payment_events (
  id           text PRIMARY KEY,
  order_id     uuid NOT NULL REFERENCES orders(id),
  type         text NOT NULL,
  amount       numeric(12, 2) NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Transactional outbox: written in the same transaction as the state change, relayed to the queue.
CREATE TABLE outbox (
  id          bigserial PRIMARY KEY,
  topic       text NOT NULL,
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX outbox_unsent ON outbox (id) WHERE sent_at IS NULL;
