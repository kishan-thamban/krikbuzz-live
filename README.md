# Krikbuzz Live

Real-time cricket match centre featuring an always-available persistent demo match, ordered WebSocket delivery with replay recovery, over-by-over fan predictions and leaderboard, moderated fan chat, grounded Ask the Match Q&A, offline PWA scorecard shell, optional browser-native voice Q&A, and opt-in VAPID Web Push wicket alerts.

Designed to run at **$0/month** on free-tier hosting (Vercel Hobby, Render Free, Neon Free PostgreSQL, and Upstash Redis Free).

---

## Architecture

```text
krikbuzz-live/
├── apps/
│   ├── web/        React 19 + TypeScript + Vite SPA, PWA shell & Service Worker
│   ├── api/        Express 5 REST API + native WebSocket hub (/ws)
│   └── worker/     Demo simulator, transactional outbox relay, settlement,
│                   optional AI commentary, and optional VAPID Web Push worker
├── packages/
│   ├── shared/     Shared Zod contracts, cricket rules, prediction scoring, LLM client
│   └── db/         Prisma 7 schema, migrations, row locking, outbox & push helpers
├── render.yaml     $0/month combined API + WS + embedded worker Blueprint
├── vercel.json     SPA rewrite & security headers (mirrored in apps/web/vercel.json)
└── DEPLOYMENT.md   Full zero-cost deployment guide & quota estimates
```

### Key Reliability Guarantees
- **Persistent match engine:** Single PostgreSQL `Match` row lock (`FOR UPDATE`) serializes ball insertion (`nextSeq`), prediction submission, and over settlement atomically with transactional `OutboxEvent` creation.
- **Ordered realtime delivery:** WebSocket clients subscribe via `/ws?matchId=<id>&since=<seq>` with subscribe-first Redis Pub/Sub handoff, bounded PostgreSQL catch-up replay, deduplication by `(matchId, seq)`, and automatic reconnect/HTTP fallback polling.
- **Start-to-start simulator scheduling:** `DemoMatchSimulator` schedules ticks from tick start (no overlapping executions or burst catch-ups) and coordinates leadership with a Redis lease renewed at ~`TTL/2` (`15s`).
- **Fail-closed security & quotas:** Server-verified JWTs with `tokenVersion` revocation, atomic Redis Lua rate limits (`503` + `Retry-After` if Redis is unavailable), shared LLM RPM/RPD budgets, and opt-in Web Push with recoverable delivery leases.

---

## Tech Stack

- **Frontend:** React, TypeScript, Vite, Tailwind CSS, React Router, Zustand, TanStack Query, Vitest
- **Backend:** Node.js 22+, Express 5, `ws`, Zod, Argon2id, JWT, `ioredis`, `web-push`
- **Data:** PostgreSQL 17 (Prisma 7 + `PrismaPg`), Redis 7 (Pub/Sub, Lua rate limits, leader locks)
- **Tooling:** pnpm workspaces, TypeScript, Oxlint, Vitest

---

## Local Setup

### Prerequisites
- Node.js `>= 22`
- pnpm `10.x`
- Docker (PostgreSQL 17 + Redis 7) or local PostgreSQL & Redis instances

### 1. Install dependencies & configure environment

```powershell
pnpm install --frozen-lockfile
Copy-Item .env.example apps/api/.env
```

Set local development values in `apps/api/.env` (never commit `.env` files or secrets):
- `DATABASE_URL` — local PostgreSQL URL (e.g., `postgresql://<user>:<pass>@localhost:5432/krikbuzz_dev`)
- `DIRECT_URL` — direct PostgreSQL URL for migrations
- `REDIS_URL` — local Redis URL (e.g., `redis://localhost:6379/0`)
- `JWT_SECRET` — random string, at least 32 characters
- `CORS_ORIGIN` — `http://localhost:5173`

### 2. Generate Prisma client, migrate & seed

```powershell
pnpm --filter @krikbuzz/db db:generate
pnpm --filter @krikbuzz/db db:deploy
pnpm --filter @krikbuzz/api seed
```

### 3. Run locally

```powershell
pnpm dev:api
pnpm dev:worker
pnpm dev:web
```

*(Or set `EMBED_WORKER=true` on the API to run API, WebSocket hub, and worker in a single process, matching the Render Free deployment.)*

---

## Testing & Verification Commands

Backend integration tests require isolated `TEST_DATABASE_URL` (database name ending in `_test`) and `TEST_REDIS_URL` (separate DB index such as `/1`):

```powershell
pnpm build
pnpm typecheck
pnpm lint
pnpm test
```

Health & capability checks:
- `GET /api/health` — lightweight liveness probe (`200 { "status": "ok" }`, does not touch DB/Redis or wake an idle simulator).
- `GET /api/health/details` — checks PostgreSQL, Redis, failed outbox count, and embedded worker status/metrics (`503` if degraded).
- `GET /api/capabilities` — secret-free flags reporting which optional features are enabled (`chatModeration`, `askMatch`, `commentary`, `wicketPush`).

---

## Deployment & $0/Month Constraints

See [`DEPLOYMENT.md`](./DEPLOYMENT.md) for the complete Render Free + Neon Free + Upstash Redis Free + Vercel Hobby deployment checklist and monthly quota calculations.

- **Idle pause (`SIMULATOR_IDLE_PAUSE_MS=300000`):** After 5 minutes without active WebSocket viewers or non-passive match API traffic, the simulator pauses, releases its Redis leader lock, and stops background SQL polling so Neon can scale to zero and Upstash stays within its 500k commands/month free limit.
- **Render Free cold starts:** The free web service spins down after 15 minutes of inactivity (~30–60s cold wake-up).
- **Disabled optional features by default:** To maintain $0/month cost and safe fail-closed defaults, the following are disabled in `render.yaml` until explicitly configured with keys:
  - AI chat moderation (`MODERATION_PROVIDER=unconfigured` → chat sending returns `503` until configured)
  - Ask the Match (returns `503` until `LLM_*` variables are configured)
  - AI ball commentary (`COMMENTARY_ENABLED=false`)
  - Background Web Push wicket alerts (`WEB_PUSH_ENABLED=false`; run `npx web-push generate-vapid-keys` to generate keys when enabling)
