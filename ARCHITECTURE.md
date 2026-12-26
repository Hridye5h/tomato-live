# Tomato Live: Architecture

Order dispatch and live tracking backend. TypeScript, Postgres, Redis.

> This describes what is built. Ideas that are not built are marked as such.

## 1. The rules this system must never break

| # | Invariant | Enforced by |
|---|---|---|
| I1 | An order has at most one rider | Conditional update on `orders` + partial unique index on accepted offers |
| I2 | An order has at most one open offer | Partial unique index on open offers |
| I3 | A rider never exceeds capacity | `CHECK (load BETWEEN 0 AND capacity)` on `riders` |
| I4 | An offer cannot be accepted after 30 seconds | `expires_at` checked inside the accept transaction, using the database clock |
| I5 | An order is not accepted by the restaurant before payment | Guard in the state machine transaction |
| I6 | The same `Idempotency-Key` never creates two orders | Primary key `(customer_id, key)` |
| I7 | A payment event is applied at most once | Primary key on the provider's event id |

**Main design decision:** Postgres decides, Redis accelerates. Every invariant is a database constraint or a conditional update. Redis holds locations, job timers and pub/sub. If Redis loses everything, dispatch slows down but correctness does not change.

## 2. System overview

```mermaid
flowchart LR
  C[Customer] -->|create order, track| API
  R[Restaurant] -->|ACCEPTED, READY| API
  D[Rider] -->|ping every 5s, accept| API
  P[Payment provider] -->|signed webhook| API

  subgraph App["One deployable (Node.js)"]
    API[Order API]
    LOC[Location ingestion]
    WRK[Dispatch worker]
    REC[Recovery loop]
    GW[Realtime gateway, SSE]
    SUP[AI support]
  end

  API --> PG[(Postgres)]
  API -->|enqueue| Q[[BullMQ queue]]
  Q --> WRK
  WRK -->|nearest riders| GEO[(Redis GEO)]
  WRK -->|reserve and offer| PG
  REC -->|repair missed work| PG
  REC --> Q
  LOC --> GEO
  LOC -->|publish position| PS{{Redis pub/sub}}
  PS --> GW
  PG -->|NOTIFY status changes| GW
  GW -->|location, status, ETA| C
  SUP -->|read-only tools| PG
  SUP --> LLM[Claude API]
```

It is one codebase and one process. Several copies can run side by side: they share no memory, and queue jobs, recovery and rate limits are safe to share. The worker and recovery loop are started in `main.ts`, so moving them to a service of their own would be a small change.

| Module | Responsibility | Must not do |
|---|---|---|
| `orders` | Create, read, state transitions | Find or assign riders |
| `dispatch` | Offers, accept, expiry, retry | Search for riders inside an HTTP request |
| `locations` | Ingest pings, nearest-rider query, offline detection | Write Postgres on each ping |
| `tracking` | SSE streams, ETA | Change state |
| `payments` | Verify and apply webhooks | Move an order to `ACCEPTED`, unless `AUTO_ACCEPT_ON_PAYMENT` is on |
| `support` | Answer questions, classify delays | Write anything |

## 3. Stack

| Need | Choice | Why |
|---|---|---|
| HTTP | Fastify + Zod | Schemas drive validation, types and OpenAPI from one place |
| Database | Postgres with hand-written SQL (`pg`) | Locks and conditional updates stay visible and explainable |
| Queue | BullMQ on Redis | Delayed jobs give us the 30-second offer timer |
| Location | Redis GEO | In-memory writes and radius search sorted by distance |
| Realtime | SSE | Traffic is one-way; works over plain HTTP and is easy to test |
| Auth | JWT (HS256), `scrypt` password hashes | No native dependencies |
| Tests | Vitest against real Postgres and Redis | Races cannot be tested with mocks |

## 4. Data model

```mermaid
erDiagram
  users ||--o| riders : "is a"
  users ||--o| restaurants : "is a"
  users ||--o{ orders : places
  restaurants ||--o{ orders : prepares
  riders |o--o{ orders : delivers
  orders ||--o{ offers : "is offered in"
  riders ||--o{ offers : receives
  orders ||--o{ order_events : logs
  orders ||--o{ payment_events : "is paid by"
```

A rider's or restaurant's id **is** the user id, so `token.sub === params.id` is the whole ownership check.

```sql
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
  cancelled_at   timestamptz
);
CREATE INDEX orders_waiting ON orders (ready_at)
  WHERE status = 'READY' AND rider_id IS NULL;

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id),
  rider_id     uuid NOT NULL REFERENCES riders(id),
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
```

### Redis keys

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO | Live position of every online rider |
| `riders:seen` | Sorted set, score = last ping in ms | Offline detection |
| `rider:{id}:loc` | String (JSON), 120s expiry | Latest position with its timestamp |
| `ch:rider:{id}` | Pub/sub | Position changes |
| `limit:{rule}:{subject}` | Hash, expires when full again | Rate limit buckets |
| `bull:*` | BullMQ | Dispatch and expiry jobs |

Redis should run with `maxmemory-policy noeviction`, so it never silently drops queue data. If it did, recovery (6.5) would still find the work.

## 5. Order state machine

```mermaid
stateDiagram-v2
  [*] --> PLACED
  PLACED --> ACCEPTED: restaurant, only if paid
  ACCEPTED --> READY: restaurant
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer, restaurant, admin
  ACCEPTED --> CANCELLED: restaurant, admin
  READY --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

- "Assigned" is not a status, because the brief's list has none. An assigned order is `READY` with `rider_id` set.
- The transition table is one constant in code. Anything not in it returns `409 ILLEGAL_TRANSITION`, including repeating the current status.
- Admins may perform any legal transition, but cannot invent one. They cannot accept an unpaid order (`409 PAYMENT_REQUIRED`) or pick up without a rider (`409 NO_RIDER_ASSIGNED`).
- Each transition locks the order row, checks the rule, updates, and writes `order_events` in one transaction.
- `DELIVERED` and `CANCELLED` release the rider's `load` in the same transaction.
- Cancelling a paid order sets `payment_status = 'REFUND_DUE'`.

## 6. Dispatch

### 6.1 Flow

```mermaid
sequenceDiagram
  participant R as Restaurant
  participant A as API
  participant Q as Queue
  participant W as Worker
  participant G as Redis GEO
  participant DB as Postgres
  participant D as Rider

  R->>A: status = READY
  A->>DB: commit READY
  A->>Q: enqueue dispatch(order)
  A-->>R: 200, no waiting
  Q->>W: dispatch(order)
  W->>G: nearest online riders
  W->>DB: tx: lock order, load+1, insert offer
  W->>Q: expiry job in 30s
  D->>A: GET offers, then accept
  A->>DB: tx: accept if open and in time
  alt accepted in time
    DB-->>A: rider set on order
    A-->>D: 200
  else 30s passed
    W->>DB: tx: EXPIRED, load-1
    W->>Q: dispatch(order) to next rider
  end
```

### 6.2 Offering an order

1. Load the order. Stop if it is not `READY`, already has a rider, or has an open offer. This makes duplicate jobs harmless.
2. `GEOSEARCH` within 10 km of the restaurant, nearest first. Riders silent for 60 seconds are dropped.
3. Keep riders with a free slot. Sort by how many times each was already offered this order, then by distance, so everyone nearby gets one chance before anyone gets a second. Someone who declined is skipped for 30 seconds.
4. For each candidate, run **one short transaction per candidate**:

```sql
BEGIN;
SELECT status, rider_id FROM orders WHERE id = $order FOR UPDATE;   -- re-check it still needs a rider

UPDATE riders SET load = load + 1
 WHERE id = $rider AND load < capacity;                             -- 0 rows: no slot left, try the next rider

INSERT INTO offers (order_id, rider_id, distance_m, expires_at)
VALUES ($order, $rider, $dist, clock_timestamp() + interval '30 seconds');
COMMIT;
```

5. No rider found: the order stays `READY`, and recovery (6.5) tries again every 2 seconds, oldest order first, until a rider is free or the order is cancelled.

**An offer reserves capacity.** `load` counts open offers as well as active orders. Without this, a burst of orders would all be offered to the same nearest rider, who could accept only two. With it, every open offer can really be accepted, and a burst spreads across riders. The cost is that an unresponsive rider holds a slot for up to 30 seconds.

### 6.3 Accepting an offer

```sql
BEGIN;
SELECT id FROM orders WHERE id = $order FOR UPDATE;

UPDATE offers SET status = 'ACCEPTED', responded_at = clock_timestamp()
 WHERE id = $offer AND rider_id = $rider
   AND status = 'OFFERED' AND expires_at > clock_timestamp();       -- I4

UPDATE orders SET rider_id = $rider, assigned_at = clock_timestamp()
 WHERE id = $order AND status = 'READY' AND rider_id IS NULL;       -- I1
COMMIT;   -- if either update touched 0 rows: ROLLBACK
```

`load` does not change, because the offer's reservation becomes the order's slot.

| Situation | Response |
|---|---|
| Accepted in time | `200` |
| Same rider retries an accepted offer | `200`, same result |
| Past 30 seconds, even if the expiry job has not run yet | `410 OFFER_EXPIRED` |
| Order cancelled, or offer closed | `409 OFFER_NOT_OPEN` |
| Offer belongs to another rider | `403 FORBIDDEN` |

We use `clock_timestamp()`, not `now()`. `now()` is frozen at the start of the transaction, so a request that waited for a lock could accept an offer that had expired while it waited.

### 6.4 Races

| Race | What happens |
|---|---|
| Two workers dispatch the same order | They queue on the order row lock. The second sees an open offer and stops; the unique index is the backstop |
| Many orders want the same rider | `load < capacity` is re-evaluated after each lock, so only free slots are taken |
| Accept and expiry arrive together | Both need `status = 'OFFERED'`. The first to lock wins; the other changes 0 rows |
| Accept and cancel arrive together | Serialised by the order row lock |
| Rider double-taps accept | The second call finds the accepted offer and returns the same result |

**Deadlocks:** every transaction locks the order first and then at most one rider. Trying one candidate per transaction keeps that true.

### 6.5 Crash recovery

The API commits `READY` and then enqueues. A crash in between would lose the job, so every 2 seconds a recovery loop asks Postgres, not Redis, what is due. It:

- expires offers past `expires_at`, releases `load`, and offers the order to the next rider;
- offers any `READY` order that has no rider and no open offer, up to 500 per pass. The next pass continues where this one stopped, so orders that nobody can take never block the ones behind them.

We checked this by killing the server in the middle of 300 orders and 100 riders, and by emptying Redis in a test. Every order was still assigned, once.

The `orders` table acts as the outbox. Jobs may run more than once, and every handler is safe to repeat.

## 7. Rider locations

One ping is one Redis transaction, one round trip, and no Postgres write:

```
MULTI
GEOADD  riders:geo  <lng> <lat> <riderId>
ZADD    riders:seen <nowMs> <riderId>
SET     rider:<id>:loc '{"lat":..,"lng":..,"at":..}' EX 120
PUBLISH ch:rider:<id> '{"lat":..,"lng":..,"at":..}'
EXEC
```

- **Offline:** riders whose last ping is 60 seconds old are removed. Every nearest-rider search does this first, so its accuracy does not depend on the background sweep, which runs every 5 seconds.
- **No lost riders:** the sweep is one Lua script and the ping is one transaction, so neither can run in the middle of the other. Without the transaction, a sweep between `GEOADD` and `ZADD` saw the old last-seen time and deleted the new position. A test aims sweeps into the middle of ping streams to guard this.
- **Range:** latitude is limited to ±85°, because Redis GEO cannot index the poles.
- **Snapshot:** every 10 seconds changed positions are written to `riders` in one multi-row update, by one instance at a time.
- **Recovery:** if Redis restarts, positions refill as riders ping, normally within 5 seconds.

**How writes scale**

| Stage | Change |
|---|---|
| Now | One Redis; each ping is O(log n) in memory |
| More API traffic | More API instances; ingestion is stateless |
| One Redis is not enough | Split `riders:geo` by city or zone; dispatch queries the pickup zone and its neighbours |
| Location history needed | Append to a stream and bulk-load it; never on the request path |

For scale: 5,000 riders pinging every 5 seconds is 1,000 pings a second.

## 8. Live tracking

`GET /api/orders/:id/track` returns `text/event-stream`. Every event carries the full state, so a client that misses one is corrected by the next:

```
event: location
data: {"order_id":"…","status":"PICKED_UP","rider_id":"…","location":{"lat":12.97,"lng":77.59,"updated_at":"…"},"eta_seconds":540,"eta_at":"…"}
```

- **Event names:** `snapshot` on connect and every 15 seconds, `status`, `location`.
- **Status changes** travel by Postgres `NOTIFY`, sent inside the transaction that makes the change. Postgres delivers it only on commit, so clients never see a change that was rolled back, and a crash cannot lose one that was saved. Publishing to Redis after the commit would allow both.
- **Positions** travel by Redis pub/sub, straight from the ping.
- **Fan-out:** each process holds one Postgres and one Redis connection, shared by all its streams. A rider's channel is subscribed to only while someone is watching.
- **No gap on connect:** the stream listens first and reads the order second. News older than what it read is ignored.
- **Every step is shown,** even if the order has already moved on when the event is sent.
- **Lost messages:** while a listener reconnects, messages can be lost. The 15-second snapshot corrects that, and also keeps the connection alive.
- **Slow clients** skip positions instead of filling server memory.
- **End:** the stream closes after `DELIVERED` or `CANCELLED`, and the rider's position is no longer shown.
- **Auth:** `Authorization` header, or `?token=` because browsers' `EventSource` cannot set headers. The token is hidden in logs.

### ETA

`travel(a, b) = haversine(a, b) × 1.3 road factor ÷ 20 km/h`

| Stage | ETA |
|---|---|
| Before `READY` | Remaining prep + assignment allowance + restaurant to customer |
| `READY`, no rider | Assignment allowance (10 min) + restaurant to customer |
| `READY`, rider assigned | Rider to restaurant + 2 min handover + restaurant to customer |
| `PICKED_UP` | Rider to customer |

It is recalculated on every ping. It ignores live traffic; a routing API could replace `travel()` without other changes.

## 9. Payments

1. Keep the **raw** request bytes for this route. Re-serialised JSON would not match the signature.
2. Parse `X-Signature: t=…,v1=…`. Reject if `t` is more than 5 minutes away from now.
3. Compute `HMAC-SHA256(secret, "<t>.<raw body>")` and compare in constant time.
4. In one transaction, holding the order lock: insert the event id, check the amount against `orders.total`, set `payment_status = 'PAID'`.

| Case | Response | Effect |
|---|---|---|
| Valid, first time | `200` | Order marked paid |
| Bad, missing or stale signature | `401` | None |
| Same event id again | `200 {"duplicate": true}` | None |
| Amount does not match | `422` | None |
| Unknown order | `404` | None |
| Order already cancelled | `200` | `REFUND_DUE` |
| Already paid by a different event | `200` | Logged as `EXTRA_PAYMENT` for ops |
| Event type we do not handle | `200` | None |

Duplicates return `200` because a real provider retries anything else. Paying does not move the order to `ACCEPTED`; it unlocks the restaurant's ability to do so. `AUTO_ACCEPT_ON_PAYMENT=true` accepts it immediately instead.

A refused event rolls back completely, so its id is not used up and a corrected event can still be applied.

## 10. AI support

`POST /api/support/ask` with `{ "order_id", "question" }`. A customer may leave out `order_id` to ask about their latest order.

```mermaid
flowchart LR
  Q[Question] --> A[Check caller owns the order]
  A --> L[Claude with read-only tools]
  L -->|tool call| T[get_order_status, get_delay_reason]
  T --> L
  L --> V{Everything it says is backed by our data?}
  V -->|yes| OK[AI answer]
  V -->|no, error or timeout| F[Template answer from the same data]
```

**How we stop invented statuses**

1. The tools take no arguments. The server ties them to one order the caller may see, so no question can reach another order.
2. The model must also return the status it is relying on. We compare it with the database.
3. We check the text itself. A sentence that says the order was delivered, picked up, ready or cancelled must match the real status, and every number must have come from a tool.
4. A wrong claim, a missing lookup, a refusal, an error or 15 seconds without an answer all lead to a template filled from the same data. `source` says which one the customer got.
5. Every other field of the response comes from our code, never from the model.

The text check is a set of English patterns, so it is a second line of defence behind the status check. It is strict on purpose: refusing a good answer costs only some style.

**Delay reasons are rules, not AI**, so ops can trust, test and count them. An order is late when its expected or actual delivery is more than 2 minutes past `promised_at`. Each stage is compared with the time planned for it, and the stage that overran most is the reason. So the reason stays right after the order moves on, and also explains delivered orders.

| Reason | Stage | Planned time |
|---|---|---|
| `NOT_LATE` | | |
| `PAYMENT_PENDING` | Placed to paid | 0 |
| `RESTAURANT_NOT_ACCEPTED` | Paid to accepted | 0 |
| `KITCHEN_DELAY` | Accepted to ready | The restaurant's prep time |
| `NO_RIDER_AVAILABLE` | Ready to assigned, no offers made | 2 min |
| `RIDERS_NOT_RESPONDING` | Ready to assigned, after offers | 2 min |
| `RIDER_SLOW_TO_PICKUP` | Assigned to picked up | 8 min |
| `SLOW_TRANSIT` | Picked up to delivered | Estimated travel time |
| `RIDER_OFFLINE` | Late, and the rider has been silent for 60 seconds. Comes before the others, because ops can act on it | |

`GET /api/ops/delays` (admin) counts the last 24 hours' late orders by reason and lists them, worst first.

**Model:** `claude-opus-5-6` at low effort, changed with `SUPPORT_MODEL`. It is called directly, or through OpenRouter if only that key is set. We run the tool loop ourselves on the Messages API, because each question needs only one or two lookups, and we do not let the API keep the conversation between turns.

## 11. API

| Method and path | Who | Notes |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login` | Public | Admins are seeded, never registered |
| `POST /api/orders` | Customer | `Idempotency-Key` required |
| `GET /api/orders/:id` | Order's customer, restaurant, rider, admin | Includes `id`, `status`, `total` |
| `POST /api/orders/:id/status` | By transition, section 5 | `{ "status": "READY" }` |
| `GET /api/orders/:id/track` | Same as reading the order | SSE |
| `POST /api/riders/:id/location` | That rider | `{ "lat", "lng" }`, returns `202` |
| `GET /api/riders/:id/offers` | That rider | `{ "offers": [{ "offer_id", "order_id" }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | That rider | Section 6.3 |
| `POST /api/riders/:id/offers/:offerId/decline` | That rider | Moves to the next rider at once |
| `POST /api/payments/webhook` | Signature | Section 9 |
| `POST /api/payments/mock/:orderId/pay` | Order's customer | Mock provider: signs an event and sends it to the webhook. Off unless `MOCK_PAYMENTS_ENABLED=true` |
| `POST /api/support/ask` | Same as reading the order | Section 10 |
| `GET /api/ops/delays` | Admin | Delay summary |
| `POST /api/eval/actors` | Open when `EVAL_HOOKS_ENABLED=true`, otherwise `404` | Counts are capped |
| `GET /docs`, `GET /health`, `GET /ready` | Public | OpenAPI, liveness, dependency check |

**Every error has one shape:**

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "Cannot go from PLACED to READY", "details": {}, "request_id": "…" } }
```

`400` validation · `401` not authenticated · `403` not yours · `404` missing · `409` state conflict · `410` offer expired · `422` valid but unacceptable · `429` rate limited

**Idempotent creation:** the key, a hash of the body and the order are written in one transaction. A concurrent repeat waits on the primary key, then returns the original order. The same key with a different body returns `422`. A failed attempt rolls back and does not use up the key.

**Order body:** the brief does not define it, so `normalize.ts` maps common spellings (`restaurantId`, `qty`, `delivery_location`) to ours before validation. It only renames fields; the schema still decides what is valid. A missing `drop` becomes a point near the restaurant, and a missing price becomes ₹100 in place of a menu lookup.

**Eval riders** are created near the given point and count as having just pinged, so they are available immediately. They follow the normal 60-second rule afterwards.

## 12. Security

- Roles are checked on the route and ownership in the handler.
- Zod rejects bad types, ranges and oversized bodies before any handler runs.
- All SQL is parameterised.
- Request logs hold only the method, address and IP. Headers and bodies are never logged, and a token in a tracking URL is hidden.
- **Known exposure:** the brief publishes the webhook secret and needs an open actor-creation hook. Both are controlled by environment settings and must be changed for real use.

### Rate limits

Each account has a token bucket per rule: short bursts are fine, constant hammering gets `429 RATE_LIMITED` with a `Retry-After` header.

| Rule | Counted per | Burst | Refill | When used up |
|---|---|---|---|---|
| Reads | Account | 2,000 | 500 a second | `429` |
| Writes, including location pings | Account | 600 | 20 a second | `429` |
| Login | Email | 30 | 1 a second | `429` |
| Questions answered by the AI model | Account | 20 | 1 every 5 seconds | A template answers instead, so the customer is still helped and the bill is capped |

- **Per account, not per token or IP.** Logging in again does not reset the limit, and many riders behind one address do not share one.
- **One step in Redis.** A Lua script reads, refills and takes the token, so simultaneous requests cannot spend the same one, even through different servers. It uses Redis's clock.
- **Without Redis, requests are allowed.** The limit protects the service, so it must not be what takes it down. A stuck Redis costs a request about a second.
- **Not limited:** the webhook, because it is signed and providers retry; the eval hook, which tests rely on; and registration, which has no account yet. A public launch should add a per-IP limit at the proxy.
- `RATE_LIMIT_ENABLED=false` switches it off. The full simulation (section 16) never reaches a limit.

## 13. Deployment

It runs on Railway in Singapore: one app service built from the `Dockerfile`, with Postgres and Redis on a private network.

- The container applies migrations and then starts the server. Instances that start together take turns. A new version gets traffic only once `/ready` succeeds.
- Railway closes any HTTP response after 15 minutes, live streams included. Browsers' `EventSource` reconnects by itself, and the first event after connecting is a full snapshot, so nothing is lost.
- On `SIGTERM`: stop new requests, close streams, let running jobs finish, close connections.
- Logs are JSON. Every line about a request carries its id, which is also the `request_id` in error responses.

## 14. Trade-offs

| Decision | Alternative | Why this one |
|---|---|---|
| Row locks and conditional updates | Redis lock (Redlock) | The lock lives with the data, so there is no expiry window or second source of truth |
| One offer at a time | Broadcast to several riders | The brief asks for nearest first; broadcast is quicker but wastes riders' attention |
| Reserve capacity on offer | Check only on accept | Every offer can be honoured, and bursts spread out |
| Greedy nearest rider | Batch-optimised matching | Simple and fast; optimal matching matters at higher density |
| SSE | WebSocket | One-way data; simpler to run and test |
| Recovery loop over `orders` | Separate outbox table | One less table; the state we need is already there |
| One process | Microservices | Allowed by the brief; module boundaries allow a later split |
| Postgres `NOTIFY` for status changes | Redis pub/sub | Atomic with the change. Commits that notify take turns, which would matter at thousands of changes a second |
| Rate limits that let requests through when Redis is down | Refuse them | An outage of the limiter should not stop deliveries |
| Straight-line ETA × 1.3 | Routing API | No external dependency or cost; less accurate |

## 15. Known limits

- A rider who goes offline after accepting is flagged as `RIDER_OFFLINE`, not reassigned automatically.
- ETA for a rider carrying two orders does not include the extra stop.
- Orders are not batched into one route on purpose, and there is no surge-aware assignment. A rider with a free slot can still carry two orders.
- Someone who knows a customer's email can use up its login limit. That delays new logins by seconds and does not affect existing tokens.
- One Postgres and one Redis: a restart of either is a short outage, not data loss.
- An order that no rider ever takes is retried until an admin cancels it. It does not block others, but thousands of them would make each retry slower.

## 16. Checking the whole system

`npm run simulate` plays 200 orders and 100 moving riders against a running server, over HTTP only, so it works on the live deployment too. It does not trust the server's own bookkeeping: it records each successful accept itself, and compares.

| Check | How it is seen from outside |
|---|---|
| No double assignment | Two riders were both told their accept worked for one order |
| No rider over capacity | Open offers plus orders held at the same moment exceed the rider's capacity |
| No late accepts | An accept sent 31 seconds after the offer was first seen must fail |
| No duplicate orders | Two simultaneous requests with one key must return one order |
| Tracking is right | Statuses never go backwards, and every customer sees the delivery |
| Everything arrives | Every order ends as `DELIVERED`, with the rider who accepted it |

An order counts as held for slightly less time than it really is, so the simulator can miss a very short overload but never reports a false one. The `CHECK` on `riders.load` covers that gap. `--database-url` also runs `scripts/invariants.sql` at the end.
