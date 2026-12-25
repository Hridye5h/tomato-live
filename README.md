# Tomato Live

Order dispatch and live tracking backend: TypeScript, Postgres, Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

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

Then move it along with `POST /api/orders/:id/status` and `{ "status": "ACCEPTED" }`.

**Known limit:** there is no menu, so item prices come from the request, and an item without one costs ₹100. A real system would look prices up.

## Checks

```sh
npm test            # unit and integration; recreates the tomato_test database
npm run lint
npm run typecheck
```

## Feature status

| Feature | Status |
|---|---|
| Project skeleton, health checks, API docs, database schema | Done |
| M1 Auth and roles | Register, login, tokens and role guard done, with ownership checks on orders |
| Eval actors hook | Done |
| M2 Orders | Done: idempotent creation, status rules, cancellation |
| M3 Rider locations | Not started |
| M4 Dispatch | Not started |
| M5 Live tracking | Not started |
| M6 Payments | Not started |
| M7 AI support | Not started |

## AI usage log

| Phase | Where AI helped | How it was checked |
|---|---|---|
| Design | Claude Code drafted the architecture and schema from the brief | Constraints and core SQL run against Postgres |
| 0 Skeleton | Claude Code wrote the skeleton, migrations runner, tests and CI | Unit and integration tests on real Postgres and Redis. Running the build with no databases exposed a startup crash, now fixed |
| 1 Auth | Claude Code wrote auth, the role guard, test logins and the eval hook | Tests for forged and expired tokens, 10 simultaneous registrations, and exact response shapes |
| 2 Orders | Claude Code wrote the orders module and its tests | All 36 status pairs for every role. Removing the row lock made the race tests fail, so they do detect the bug they are for |
