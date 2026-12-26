# Tomato Live

Order dispatch and live tracking backend: TypeScript, Postgres, Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

**Live:** https://api-production-f94f2728.up.railway.app · [API docs](https://api-production-f94f2728.up.railway.app/docs) · [health](https://api-production-f94f2728.up.railway.app/ready)

## Run locally

You need Node 24+, Postgres 17 and Redis 7 (on Windows, Memurai works).

```sh
npm install
cp .env.example .env
createdb -U postgres tomato
npm run migrate      # also creates the test logins
npm run dev
```

API docs are at http://localhost:3000/docs.

## Test logins

`POST /api/auth/login` with any of these and the password `tomato-demo-2026`. They are public on purpose, for reviewers.

| Role | Email |
|---|---|
| Customer | `customer@tomato.test` |
| Restaurant | `restaurant@tomato.test` |
| Rider | `rider@tomato.test` |
| Admin | `admin@tomato.test` |

Send the returned token as `Authorization: Bearer <token>`. For bulk test accounts, set `EVAL_HOOKS_ENABLED=true` and use `POST /api/eval/actors`.

## Place an order

```http
POST /api/orders
Authorization: Bearer <customer token>
Idempotency-Key: any-unique-text

{ "restaurant_id": "…", "items": [{ "name": "Dosa", "quantity": 2, "price": 80 }], "drop": { "lat": 12.98, "lng": 77.60 } }
```

If you send far too many requests, you get `429` with a `Retry-After` header. The limits are in [ARCHITECTURE.md](ARCHITECTURE.md#rate-limits).

Then move it along with `POST /api/orders/:id/status` and `{ "status": "ACCEPTED" }`.

**Known limit:** there is no menu, so item prices come from the request, and an item without one costs ₹100. A real system would look prices up.

## Pay for an order

A restaurant can accept an order only once it is paid. Either let the mock provider pay, as the customer:

```http
POST /api/payments/mock/<order id>/pay
```

or send a signed event to `POST /api/payments/webhook`:

```sh
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"…","amount":160}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$PAYMENT_WEBHOOK_SECRET" | sed 's/.*= //')
curl -H "X-Signature: t=$T,v1=$SIG" -d "$BODY" http://localhost:3000/api/payments/webhook
```

## Deliver an order

When the restaurant sets `READY`, the nearest free rider gets an offer for 30 seconds. As that rider:

```http
GET  /api/riders/<rider id>/offers
POST /api/riders/<rider id>/offers/<offer id>/accept
```

`/decline` passes the order to the next rider at once. Riders must send their location at least once a minute to get offers. After accepting, the rider sets `PICKED_UP` and then `DELIVERED`.

## Follow an order live

```sh
curl -N -H "Authorization: Bearer <token>" http://localhost:3000/api/orders/<order id>/track
```

This streams `snapshot`, `status` and `location` events, each with the status, the rider's location and the ETA, until the order is delivered or cancelled. In a browser, use `new EventSource('/api/orders/<order id>/track?token=<token>')` and close it when the status is `DELIVERED` or `CANCELLED`.

## Ask about an order

```http
POST /api/support/ask
{ "order_id": "…", "question": "Why is it late?" }
```

Set `ANTHROPIC_API_KEY` for answers written by Claude, or `OPENROUTER_API_KEY` with `SUPPORT_MODEL=anthropic/claude-opus-5.6`. Without it, answers come from templates filled with the same data. `GET /api/ops/delays` shows admins which orders are late and why.

## Deploy

Any host that runs a Dockerfile, with Postgres and Redis beside it. The container applies migrations, creates the test logins, then starts. Set the variables from [.env.example](.env.example), with your own `JWT_SECRET`, and use `/ready` as the health check.

On Railway, use `DATABASE_URL=${{Postgres.DATABASE_URL}}` and `REDIS_URL=${{Redis.REDIS_URL}}?family=0`, and give the app the same region as its databases.

## Checks

```sh
npm test            # unit and integration; recreates its own three test databases
npm run lint
npm run typecheck
```

## Simulate a busy evening

```sh
npm run simulate                                    # 200 orders, 100 moving riders, 2 minutes
npm run simulate -- --orders 300 --url https://…    # against any running server
npm run simulate -- --help
```

It plays the customers, restaurants and riders over HTTP. Riders move, and some decline offers or accept them too late. Customers follow their orders live, and some order twice by accident. It keeps its own record of who accepted what, and fails if it sees a double assignment, a rider over capacity, a late accept that worked, a duplicate order, a 5xx error or an undelivered order. With `--database-url` it also runs [scripts/invariants.sql](scripts/invariants.sql).

Orders are placed in mid-ocean, out of reach of everyone else's riders. The server needs `EVAL_HOOKS_ENABLED=true` and `MOCK_PAYMENTS_ENABLED=true`.

## Feature status

| Feature | Status |
|---|---|
| Project skeleton, health checks, API docs, database schema | Done |
| M1 Auth and roles | Register, login, tokens and role guard done, with ownership checks on orders |
| Eval actors hook | Done |
| M2 Orders | Done: idempotent creation, status rules, cancellation |
| M3 Rider locations | Done: pings, nearest riders, offline after 60 seconds |
| M4 Dispatch | Done: nearest rider, 30-second offers, next rider, crash recovery |
| M5 Live tracking | Done: live location, status and ETA as server-sent events |
| M6 Payments | Done: signed webhook, replay protection, mock provider |
| M7 AI support | Done: grounded answers, template fallback, delay reasons for ops. Answers from the real model have not been checked yet, only a scripted stand-in |
| Rate limiting (bonus) | Done: per account, in Redis, with `429` and `Retry-After` |
| Batching and surge-aware assignment (bonus) | Not built |
| G1 Dispatch race tests | Done: 50 simultaneous accepts, an accept against the timer, cancelling while a rider is chosen, full riders, recovery |
| G2 Simulator | Done: 300 orders and 100 riders in 2 minutes, locally and against the live deployment. All delivered, with no double assignment and no server error |

## AI usage log

| Phase | Where AI helped | How it was checked |
|---|---|---|
| Design | Claude Code drafted the architecture and schema from the brief | Constraints and core SQL run against Postgres |
| 0 Skeleton | Claude Code wrote the skeleton, migrations runner, tests and CI | Unit and integration tests on real Postgres and Redis. Running the build with no databases exposed a startup crash, now fixed |
| 1 Auth | Claude Code wrote auth, the role guard, test logins and the eval hook | Tests for forged and expired tokens, 10 simultaneous registrations, and exact response shapes |
| 2 Orders | Claude Code wrote the orders module and its tests | All 36 status pairs for every role. Removing the row lock made the race tests fail, so they do detect the bug they are for |
| 3 Payments | Claude Code wrote the webhook, mock provider and tests | Signatures made independently with OpenSSL. Four checks were broken on purpose, and tests caught each one. A flaky race test was rewritten to force the order of events with a database lock |
| 4 Locations | Claude Code wrote the location store, sweep and tests | A test that failed once in several runs turned out to be a real bug: a ping and the offline sweep could interleave and lose the rider. Reproduced in 19 of 510 rounds, fixed with a Redis transaction, then 0 of 495 |
| 5 Dispatch | Claude Code wrote dispatch, the queue worker, recovery and tests | 300 orders and 100 riders over HTTP with the server killed mid-run: all delivered, no rule broken. Five safeguards were removed one at a time. One removal went unnoticed, because the test's requests never overlapped, so that test now forces the overlap |
| 6 Tracking | Claude Code wrote the event feed, streams, ETA and tests | 300 orders followed live with the server killed mid-run: every client saw every step in order. Testing found two bugs, both fixed: shutdown waited for connections that never sent a request, and a status event could show a rider who was assigned later |
| 7 AI support | Claude Code wrote the support agent, answer checks, delay rules and tests. The product itself calls Claude to word answers | A scripted fake model lied, invented times, refused, crashed and hung: the customer always got the true status. Each of seven safeguards was removed to confirm a test notices. Trying free models later exposed one more case, now fixed and tested: an empty answer would have reached the customer |
| 8 Simulator | Claude Code wrote the simulator and its tests | Run against four servers broken on purpose (double assignment, over capacity, late accepts, duplicate orders): it caught all four. It also found a real bug: more than 500 orders that nobody could take kept newer orders from ever being retried. Fixed, and checked with 1,200 |
| 9 Rate limiting | Claude Code wrote the limiter and its tests, and compared ARCHITECTURE.md with the code | The 300-order simulation ran with limits on and none was reached. Seven breaks were made on purpose: three went unnoticed at first, so those tests were made stricter. It also explained a random failure in the simulator's test: riders pinged too rarely for its short trips (3 of 20 runs, now 0 of 20) |
| 10 Deployment | Claude Code wrote the Dockerfile and set up the hosting | The simulation ran against the public link: 300 of 300 delivered, 12 late accepts refused, 31 double presses without a duplicate, 0 server errors. A separate script, also by Claude Code, placed a full order with a webhook signed by OpenSSL. The first release failed because the app was set to run in two regions, which the hosting plan does not allow |
