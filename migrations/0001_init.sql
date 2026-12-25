-- Full schema. The reasoning is in ARCHITECTURE.md, section 4; I1-I7 are the invariants in section 1.
CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  is_eval       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id),
  lat          double precision NOT NULL,
  lng          double precision NOT NULL,
  prep_minutes int NOT NULL DEFAULT 15
);

CREATE TABLE riders (
  id           uuid PRIMARY KEY REFERENCES users(id),
  capacity     int NOT NULL DEFAULT 2 CHECK (capacity > 0),
  load         int NOT NULL DEFAULT 0,      -- open offers + undelivered orders
  last_lat     double precision,            -- periodic snapshot; Redis is live
  last_lng     double precision,
  last_seen_at timestamptz,
  CHECK (load BETWEEN 0 AND capacity)       -- I3
);

CREATE TABLE orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES users(id),
  restaurant_id  uuid NOT NULL REFERENCES restaurants(id),
  rider_id       uuid REFERENCES riders(id),
  status         text NOT NULL DEFAULT 'PLACED' CHECK (status IN
                 ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN
                 ('PENDING','PAID','REFUND_DUE')),
  items          jsonb NOT NULL,
  total          numeric(12,2) NOT NULL CHECK (total >= 0),
  drop_lat       double precision NOT NULL,
  drop_lng       double precision NOT NULL,
  promised_at    timestamptz NOT NULL,      -- "late" means past this
  placed_at      timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  accepted_at    timestamptz,
  ready_at       timestamptz,
  assigned_at    timestamptz,
  picked_up_at   timestamptz,
  delivered_at   timestamptz,
  cancelled_at   timestamptz,
  dispatch_round int NOT NULL DEFAULT 0
);
CREATE INDEX orders_waiting ON orders (ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
  round        int  NOT NULL,
  status       text NOT NULL DEFAULT 'OFFERED' CHECK (status IN
               ('OFFERED','ACCEPTED','EXPIRED','DECLINED','CANCELLED')),
  distance_m   int NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);
CREATE UNIQUE INDEX one_open_offer     ON offers (order_id) WHERE status = 'OFFERED';   -- I2
CREATE UNIQUE INDEX one_accepted_offer ON offers (order_id) WHERE status = 'ACCEPTED';  -- I1
CREATE INDEX rider_open_offers ON offers (rider_id)   WHERE status = 'OFFERED';
CREATE INDEX offers_due        ON offers (expires_at) WHERE status = 'OFFERED';

CREATE TABLE idempotency_keys (
  customer_id  uuid NOT NULL REFERENCES users(id),
  key          text NOT NULL,
  request_hash text NOT NULL,
  order_id     uuid REFERENCES orders(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (customer_id, key)                                                        -- I6
);

CREATE TABLE payment_events (
  id          text PRIMARY KEY,                                                         -- I7
  order_id    uuid NOT NULL REFERENCES orders(id),
  type        text NOT NULL,
  amount      numeric(12,2) NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE order_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id),
  type       text NOT NULL,
  actor_id   uuid,
  data       jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_events_by_order ON order_events (order_id, id);
