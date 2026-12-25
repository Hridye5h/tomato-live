# Tomato Live

Order dispatch and live tracking backend: TypeScript, Postgres, Redis. The design is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Run locally

You need Node 24+, Postgres 17 and Redis 7 (on Windows, Memurai works).

```sh
npm install
cp .env.example .env
createdb -U postgres tomato
npm run migrate
npm run dev
```

API docs are at http://localhost:3000/docs.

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
| M1 Auth and roles | Not started |
| M2 Orders | Not started |
| M3 Rider locations | Not started |
| M4 Dispatch | Not started |
| M5 Live tracking | Not started |
| M6 Payments | Not started |
| M7 AI support | Not started |

## AI usage log

| Phase | Where AI helped | How it was checked |
|---|---|---|
| Design | Claude Code drafted the architecture and schema from the brief | Constraints and core SQL run against Postgres |
| 0 Skeleton | Claude Code wrote the skeleton, migrations runner, tests and CI | Unit and integration tests on real Postgres and Redis |
