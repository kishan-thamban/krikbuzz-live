# Krikbuzz Live

**A real-time AI cricket match centre** engineered to deliver sub-second ball updates, zero-gap WebSocket reconnect replay, over-by-over fan predictions with a live leaderboard, moderated fan chat, grounded Ask the Match Q&A (with optional browser voice input/output), near-real-time every-ball AI commentary, an offline-capable PWA scorecard shell, and opt-in VAPID Web Push wicket alerts — all within a **$0/month free-tier infrastructure budget**.

- **Production Frontend:** https://krikbuzz-live-snowy-seven.vercel.app/
- **Production API / WebSocket:** https://krikbuzz-api-w4bw.onrender.com (`wss://krikbuzz-api-w4bw.onrender.com/ws`)
- **Repository:** `https://github.com/kishan-thamban/krikbuzz-live` (`main`, audited commit `d92ebea`)

---

## Key Capabilities

- **Self-built persistent match engine:** Drives an auto-looping demo match (`id: "demo"`) at a `3000ms` start-to-start cadence with zero external live cricket API dependencies.
- **Strict ordered realtime delivery:** Native WebSocket hub (`/ws?matchId=<id>&since=<seq>`) backed by Redis Pub/Sub and subscribe-first PostgreSQL catch-up replay with deduplication and gap recovery.
- **Over-by-over fan predictions & leaderboard:** Row-locked submission before the first ball of the over (`0-5`, `6-10`, `11+`), exactly-once settlement (`10` exact / `3` adjacent / `0` otherwise), tie-aware competition ranking, and refresh recovery via `GET /api/matches/:id/predictions/me`.
- **Moderated fan chat:** Persistent authenticated fan chat capped at **5 messages per 10 seconds per user** (atomic Redis Lua script), failing closed (`422` blocked, `503` unconfigured/outage) so unmoderated messages are never persisted or broadcast. *(Verified live `/api/capabilities` reports `chatModeration: true` as of `2026-12-26T10:57Z`; repo/Blueprint default remains `unconfigured`.)*
- **Every-ball AI commentary (live in production):** Asynchronous 3-session Gemini Live API pool (`models/gemini-2.5-flash-native-audio-latest`, audio discarded, text transcript used) with early `generationComplete` resolution, strict grounding validation, atomic PostgreSQL CTE persistence, bounded `15_000ms` persistence timeout recovery (`persistTimeoutMs`), and live telemetry on `GET /api/health/details`.
- **Grounded Ask the Match + optional Voice I/O:** Pre-calculated PostgreSQL match context (`POST /api/matches/:id/ask`, `{ question }` → `{ answer }`) with explicit refusal of unavailable facts, shared RPM/RPD Redis quotas, and browser-native Web Speech / `speechSynthesis` controls.
- **Persistent AI innings summaries & history archive:** On-demand Gemini 3.1 Flash Lite recaps for completed innings (`GET /api/matches/:id/innings-summary` & `/innings-history`), permanently archived in PostgreSQL `InningsSummary` behind a 24h Redis cache and singleflight lock with deterministic 3-highlight fallback.
- **Offline PWA scorecard shell, ErrorBoundary & opt-in Web Push:** Installable web manifest (SVG + 192×192 + 512×512 PNG icons), zero-dependency Service Worker excluding `/api/*` and `/ws` from caching, `localStorage` scorecard snapshot fallback, React `ErrorBoundary` recovery UI, and VAPID Web Push wicket alerts *(repo/Blueprint default `WEB_PUSH_ENABLED=false`; verified live `/api/capabilities` reports `wicketPush: true` as of `2026-12-26T10:57Z`)*.

---

## Architecture & Tech Stack

```mermaid
flowchart LR
    Web["React 19 PWA (Vercel Hobby)"]
    API["Express 5 API + /ws Hub (Render Free)"]
    Worker["Embedded Worker (Simulator, OutboxRelay, CommentaryWorker, Settlement, Optional Push)"]
    PG[("PostgreSQL 17 (Neon Free)")]
    Redis[("Redis 7 / Upstash Free (Pub/Sub, Locks, Rate Limits, Quotas)")]
    GemLive["Gemini Live API - models/gemini-2.5-flash-native-audio-latest"]
    GemText["Gemini 3.1 Flash Lite - OpenAI-compat API"]

    Web <-->|"REST + HTTPS"| API
    Web <-->|"WSS /ws?matchId&since"| API
    API <--> PG
    API <--> Redis
    Worker <--> PG
    Worker <--> Redis
    Worker <-->|"BidiGenerateContent WS, 3 sessions"| GemLive
    API <-->|"Ask Match + Moderation, when enabled"| GemText
```

| Layer | Technology |
|---|---|
| Frontend | React 19, TypeScript, Vite 8, Tailwind CSS, React Router, Zustand, TanStack Query, Zod, `lucide-react` |
| Backend | Node.js 22+, Express 5, `ws`, Helmet, CORS, Zod, Argon2id (`argon2`), JWT (`jsonwebtoken`), `ioredis`, `web-push` |
| Database / ORM | PostgreSQL 17, Prisma 7 (`@prisma/adapter-pg` / `PrismaPg`), SQL `CHECK` constraints |
| Realtime / Coordination | Redis 7 (local Docker) / Upstash Redis Free (prod TLS `rediss://`) |
| AI Providers | Gemini Live API (every-ball commentary) + Gemini 3.1 Flash Lite OpenAI-compat endpoint (Ask Match & configured moderation) |
| Monorepo / Tooling | `pnpm` 10.34 workspaces, TypeScript, Oxlint, Vitest 5 |
| Deployment | Vercel Hobby (frontend), Render Free (combined API + WS + embedded worker), Neon Free, Upstash Redis Free |

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md), [docs/API.md](./docs/API.md), [docs/DATABASE.md](./docs/DATABASE.md), [docs/AI_AND_REALTIME.md](./docs/AI_AND_REALTIME.md), and [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md) for deep dives.

---

## Local Setup (Windows PowerShell 5.1)

### Prerequisites
- Node.js `>= 22`
- `pnpm` `10.x`
- Docker Desktop (for local PostgreSQL 17 + Redis 7 via `docker-compose.yml`), or local PostgreSQL and Redis instances

### 1. Clone, install dependencies, and start local services

```powershell
git clone https://github.com/kishan-thamban/krikbuzz-live.git
Set-Location krikbuzz-live
pnpm install --frozen-lockfile
docker compose up -d
```

This starts `krikbuzz-postgres` (`localhost:5432`, database `krikbuzz`) and `krikbuzz-redis` (`localhost:6379`).

### 2. Configure environment files ([`.env.example`](./.env.example))

Copy `.env.example` to `apps/api/.env` (Git-ignored; never commit real secrets):

```powershell
Copy-Item .env.example apps/api/.env
```

`apps/worker` automatically loads `apps/api/.env` when `DATABASE_URL` is not already set in the process environment.

| Variable | Required? | Default | Purpose |
|---|---|---|---|
| `NODE_ENV` | Optional | `development` | `development` \| `test` \| `production` |
| `PORT` | Optional | `4000` | HTTP + WebSocket listen port |
| `DATABASE_URL` | **Required** | — | PostgreSQL connection string (pooled in Neon prod) |
| `DIRECT_URL` | Migrations | — | Direct PostgreSQL URL used by `prisma migrate deploy` |
| `REDIS_URL` | Prod required | `redis://localhost:6379/0` | Redis URL (`rediss://` TLS on Upstash) |
| `JWT_SECRET` | **Required** | — | Random secret (`>= 32` characters) |
| `JWT_EXPIRES_IN` | Optional | `24h` | JWT lifetime (`<n><s\|m\|h\|d>`) |
| `CORS_ORIGIN` | Prod required | `http://localhost:5173` | Comma-separated origin allowlist (no `*` in prod) |
| `TRUST_PROXY` | Optional | `false` | `false`, `true`, or hop count (set `1` on Render) |
| `EMBED_WORKER` | Optional | `false` | Run API, WS hub, and worker in one process (`true` on Render Free) |
| `AUTH_SIGNUP_RATE_LIMIT` / `AUTH_LOGIN_RATE_LIMIT` / `AUTH_LOGIN_FAIL_LIMIT` / `AUTH_RATE_WINDOW_SEC` | Optional | `10` / `20` / `10` / `900` | Atomic Redis Lua auth rate limits |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` / `SEED_ADMIN_NAME` | Optional | unset / `Match Admin` | Optional admin account created by `seed.ts` |
| `SEED_FAN_EMAIL` / `SEED_FAN_PASSWORD` / `SEED_FAN_NAME` | Optional | unset / `Demo Fan` | Optional fan account created by `seed.ts` |
| `TEST_DATABASE_URL` / `TEST_REDIS_URL` | Tests only | — | Isolated `*_test` DB and non-zero Redis DB (e.g. `/1`) |
| `DEMO_MATCH_ID` | Optional | `demo` | Simulated match identifier |
| `SIMULATOR_INTERVAL_MS` | Optional | `2500` (`3000` in `render.yaml`) | Start-to-start delivery interval (`100`–`3000` ms) |
| `SIMULATOR_LOCK_TTL_MS` | Optional | `30000` | Redis leader lock TTL (renews at ~`TTL/2`) |
| `SIMULATOR_IDLE_PAUSE_MS` | Optional | `0` (`300000` in `render.yaml`) | Pause simulation after N ms with no active viewers |
| `OUTBOX_POLL_INTERVAL_MS` / `OUTBOX_LEASE_SECONDS` / `OUTBOX_MAX_ATTEMPTS` / `OUTBOX_BACKOFF_BASE_MS` / `OUTBOX_RETENTION_DAYS` | Optional | `10000` / `30` / `10` / `2000` / `7` | Transactional outbox relay & retry config |
| `RECONCILE_INTERVAL_MS` | Optional | `120000` | Periodic prediction settlement recovery sweep |
| `BALL_RETENTION_ENABLED` / `BALL_RETENTION_DAYS` / `BALL_RETENTION_KEEP_COMPLETED_CYCLES` / `BALL_RETENTION_BATCH_SIZE` | Optional | `false` / `7` / `1` / `500` | Opt-in old-cycle `Ball` pruning (disabled by default) |
| `MODERATION_PROVIDER` / `MODERATION_TIMEOUT_MS` | Optional | `unconfigured` / `3000` | Set `MODERATION_PROVIDER=llm` with `LLM_*` to enable chat moderation |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` / `LLM_TIMEOUT_MS` / `LLM_REASONING_EFFORT` | Optional | unset / `5000` / omitted | OpenAI-compatible provider (Ask Match + moderation); `LLM_API_KEY` also powers Gemini Live |
| `LLM_RPM_LIMIT` / `LLM_DAILY_LIMIT` / `ASK_RATE_LIMIT` / `ASK_RATE_WINDOW_SEC` / `ASK_DAILY_LIMIT` | Optional | `12` / `450` / `10` / `60` / `200` | Shared atomic Redis LLM quotas + per-IP Ask Match limit |
| `COMMENTARY_ENABLED` / `COMMENTARY_PROVIDER` | Optional | `false` / `gemini-live` | Enable async commentary worker (`gemini-live` or `openai-compatible`) |
| `COMMENTARY_LIVE_MODEL` / `COMMENTARY_LIVE_POOL_SIZE` / `COMMENTARY_LIVE_ROTATE_AFTER` / `COMMENTARY_LIVE_TIMEOUT_MS` | Optional | `models/gemini-2.5-flash-native-audio-latest` / `3` / `10` / `15000` | Gemini Live pool settings |
| `COMMENTARY_POLL_INTERVAL_MS` / `COMMENTARY_BATCH_SIZE` / `COMMENTARY_RETRY_BASE_MS` | Optional | `1000` / `5` / `2000` | Worker poll, batch, and retry backoff defaults |
| `WEB_PUSH_ENABLED` / `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Optional | `false` / unset | Optional standard Web Push VAPID wicket alerts |

*(Never commit `.env` files, API keys, passwords, or database credentials.)*

### 3. Generate Prisma client, create test database, migrate, and seed

```powershell
pnpm --filter @krikbuzz/db db:generate
pnpm --filter @krikbuzz/db db:deploy
# Optional: create isolated test DB once for integration tests
docker exec krikbuzz-postgres psql -U krikbuzz -d postgres -c "CREATE DATABASE krikbuzz_test;"
$env:DATABASE_URL="postgresql://krikbuzz:krikbuzz_dev@localhost:5432/krikbuzz_test"
pnpm --filter @krikbuzz/db db:deploy
# Seed demo match (and optional accounts if SEED_* vars are set in apps/api/.env)
pnpm --filter @krikbuzz/api seed
```

### 4. Start development processes

```powershell
pnpm dev:api      # Express API + WebSocket hub on http://localhost:4000
pnpm dev:worker   # Simulator, outbox relay, settlement, commentary (if enabled)
pnpm dev:web      # Vite frontend on http://localhost:5173
```

*(Alternatively, set `EMBED_WORKER=true` in `apps/api/.env` to run API, WS hub, and worker in one process like Render Free.)*

---

## Test Accounts & Credentials Policy

**Demo / Test Account (non-administrator, `FAN` role):**

| Field | Value |
|---|---|
| **Email** | `tester@krikbuzz.com` |
| **Password** | `tester@krik` |
| **Role** | `FAN` (not an admin account) |

> **Provisioning note:** Verified against [`apps/api/src/scripts/seed.ts`](./apps/api/src/scripts/seed.ts) — this account is **not** hardcoded or automatically created by the seed script. To use it locally (or in any environment where it does not already exist), either register it via the UI / `POST /api/auth/signup` (password length `11` satisfies the `>= 8` requirement), or set `SEED_FAN_EMAIL=tester@krikbuzz.com` and `SEED_FAN_PASSWORD=tester@krik` before running `pnpm --filter @krikbuzz/api seed`. It has **not** been tested live by this documentation update.

**No hardcoded passwords or admin credentials are published in this repository.**

- **Fan account:** Create locally or via the UI using `POST /api/auth/signup` with `{ "email", "password", "name" }`. Signup always assigns role `"fan"` server-side (client-supplied roles are stripped).
- **Admin account:** `apps/api/src/scripts/seed.ts` creates an `"admin"` user only when both `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (and optional `SEED_ADMIN_NAME`, default `"Match Admin"`) are supplied via local environment variables at seed time. Re-running the seed preserves existing admin credentials and refuses to silently promote an existing `FAN` account to `ADMIN`.

---

## Verification Commands & Current Results

```powershell
pnpm build
pnpm typecheck
pnpm lint

# Package test suites (isolated krikbuzz_test + Redis DB /1)
$env:NODE_ENV="test"
$env:TEST_DATABASE_URL="postgresql://krikbuzz:krikbuzz_dev@localhost:5432/krikbuzz_test"
$env:TEST_REDIS_URL="redis://localhost:6379/1"
pnpm --filter @krikbuzz/shared test
pnpm --filter web test
pnpm --filter @krikbuzz/worker exec vitest run --fileParallelism=false
pnpm --filter @krikbuzz/api test

# Reproducible isolated 50-client WebSocket load test (NEVER run against production)
node scripts/loadtest-50-ws.mjs
```

### Verified Automated Test Totals (`main` @ `d92ebea`)

| Package | Test Files | Passed | Failed | Skipped |
|---|---:|---:|---:|---:|
| `@krikbuzz/shared` | 5 | **26** | 0 | 0 |
| `web` | 9 | **68** | 0 | 0 |
| `@krikbuzz/worker` | 7 | **62** | 0 | 0 |
| `@krikbuzz/api` | 17 | **112** | 0 | 0 |
| **Total** | **38** | **268** | **0** | **0** |

- `pnpm build`: **5/5** packages passed.
- `pnpm typecheck`: **5/5** packages passed.
- `pnpm lint`: **5/5** packages passed (0 warnings, 0 errors).

### Isolated Local 50-Client WebSocket Load Test (`scripts/loadtest-50-ws.mjs`)

> **Important:** These are **isolated local test results** (`krikbuzz_test` + Redis DB `/1` on `main` @ `d92ebea`), **not** production load-test results. Production load testing is intentionally not executed.

- **Clients:** `50/50` received all emitted live balls (`300/300` deliveries)
- **Integrity:** `0` missing, `0` duplicates, `0` out-of-order clients, `0` connection errors
- **Reconnect replay:** `10/10` disconnected clients replayed missed deliveries strictly in order from `since=<lastSeq>`
- **Broadcast latency:** **`p50 35 ms`** · **`p95 63 ms`** · **`p99 68 ms`** · **`max 69 ms`** (target: `< 1000 ms`)
- **Resource delta:** `+0.57 MB` RSS, `+11.26 MB` heap, `1.44M` Redis memory

---

## Original Specification Feature Status

| Requirement | Area | Status | Notes |
|---|---|---|---|
| **M1** | Auth & roles (signup, login, Bearer JWT, Argon2id, FAN/ADMIN RBAC, `tokenVersion` logout) | **Implemented · Tested locally** | Verified via `auth.test.ts`; server-side enforcement |
| **M2** | Live feed & data model (persistent monotonic `seq`, extras, dismissals, innings loop, SQL CHECKs) | **Implemented · Tested locally · Verified in production** | Active-viewer `demo` match verified advancing at `3000ms` start-to-start (snapshot `2026-12-26T10:57Z`: `lastBallSeq: 12638`) |
| **M3** | Realtime WebSocket hub (`/ws?matchId&since`), replay, dedup, Redis Pub/Sub | **Implemented · Tested locally · Verified in production** | Live WS replay verified with `0` dup/OOO (`2026-12-26T10:36Z`); 50-client `< 1s` test **passed locally** (`p99 68ms`), prod unrun |
| **M4** | Predictions (`0-5`, `6-10`, `11+`), lock at over start, `10/3/0` scoring, leaderboard | **Implemented · Tested locally · Verified in production** | Live leaderboard returns 2 ranked users |
| **M5** | Fan chat (`POST /api/matches/:id/chat`, `5/10s` RL, persistence, WS broadcast, moderation) | **Implemented · Tested locally · Enabled in production** | Live `/api/capabilities` reports `chatModeration: true` |
| **M6(a)** | Every-ball AI commentary (async Gemini Live 3-session pool, ordered persistence) | **Implemented · Tested locally · Verified in production** | Post-`d92ebea` snapshot (`2026-12-26T10:57Z`): `totalGenerated: 339`, `totalSaved: 338`, `buffered: 0`, `lag: 1`, `avgPersistMs: 354 ms` |
| **M6(b)** | Ask the Match (`POST /api/matches/:id/ask`, grounded facts, refusal, quotas) | **Implemented · Tested locally · Verified in production** | Live `askMatch: true`; `POST /api/matches/demo/ask` returned grounded `200` answer |
| **M6(c)** | AI chat moderation (strict JSON, `422` block, fail-closed `503`) | **Implemented · Tested locally · Enabled in production** | Live `/api/capabilities` reports `chatModeration: true` |
| **M7** | Product quality (responsive UI, states, keyboard nav, ARIA) | **Implemented · Verified live (browser) · Partial (AT unverified)** | `1440×900`, `390×844`, `360×800`, 0 console errors, `ArrowLeft`/`ArrowRight` tabs verified; real screen-reader AT unverified |
| **G1** | Redis Pub/Sub & two-instance scaling | **Implemented · Tested locally · Single-instance in production** | Tested in `wsMultiInstance.test.ts`; prod runs 1 Render Free instance |
| **G2** | Persistent AI innings summary archive (`InningsSummary` + history) | **Implemented · Verified live in production** | Live `cycle 53 inn 1` returned `status: "ready"`, `source: "ai"`, `persisted: true`, `hasScorecard: true` |
| **B1** | Web Push wicket notifications (VAPID, recoverable leases) | **Implemented · Tested locally · Enabled in production** | Live `/api/capabilities` reports `wicketPush: true`; `/api/push/config` returns valid P-256 public key (real OS delivery verification pending user subscription) |
| **B2** | Offline PWA scorecard (`manifest.webmanifest`, `sw.js`, `scorecardCache.ts`) | **Implemented · Tested locally · Partial (runtime SW unverified)** | Manifest + 3 icons + `/sw.js` (`200 OK`) & offline snapshot banner observed; runtime CacheStorage / `serviceWorker` API check & physical install unverified |
| **B3** | Voice Ask the Match (Web Speech + `speechSynthesis`) | **Implemented · Fallback verified · Hardware unverified** | Live UI toggle & fallback error message verified; real microphone capture & TTS playback unverified |

---

## AI Usage Log

| Feature | Model / Provider | Input Context Supplied | Output & Validation | Quotas, Fallback & Production Status |
|---|---|---|---|---|
| **Every-ball commentary** | Google Gemini Live API — `models/gemini-2.5-flash-native-audio-latest` (`BidiGenerateContent`, `thinkingBudget: 0`) | Grounded `<delivery>` JSON (outcome, runs/extras on current ball, authoritative score/batter/bowler totals) + `<match_state>` summary on session open/rotation | Streams PCM audio (**immediately discarded**; never buffered/stored) + `outputAudioTranscription` text. Resolved on `generationComplete`; strictly validated for length (`<= 240`), single sentence, metadata prefix, batter totals, team score, wicket/dismissal claims, and exact repeat dedupe | 3-session pool rotating every 10 deliveries. Failed outputs retry with backoff (no rule-based replacement). **Verified live in production** (`commentary: true`) |
| **Ask the Match** | Google Gemini 3.1 Flash Lite — `gemini-3.1-flash-lite` (OpenAI-compatible endpoint via `LlmClient`) | Pre-calculated `buildAskMatchContext` JSON (innings scores, batting/bowling figures, top scorer, top wicket-taker, last 10 deliveries, explicit `unavailableData` list) + escaped `<question>` | Plain-text grounded answer; refuses unsupported questions. Never receives full history or PII | Shared Redis Lua quota (`LLM_RPM_LIMIT=12`, `LLM_DAILY_LIMIT=450`, `ASK_DAILY_LIMIT=200`) + per-IP `10/60s`. Fails closed (`429`/`503`). **Enabled in production** (`askMatch: true`) |
| **Chat moderation** | Google Gemini 3.1 Flash Lite — `gemini-3.1-flash-lite` (same `LlmClient`) | Escaped `<message>` text only (after deterministic empty/control-char pre-check) | Strict JSON `{"allowed": boolean, "reason"?: string}` validated with Zod. Blocks with HTTP `422` (never persisted/broadcast) | Shares `LLM_RPM_LIMIT=12` & `LLM_DAILY_LIMIT=450`. Fails closed (`503`) on timeout/error/malformed JSON/Redis outage. **Enabled in production** (`chatModeration: true`) |
| **Innings summary archive (G2)** | Google Gemini 3.1 Flash Lite — `gemini-3.1-flash-lite` (same `LlmClient`) | Strictly derived `buildInningsSummaryContext` JSON (totals, batting/bowling figures, real partnerships, phases, turning points) | Strict JSON (`headline`, `overview`, `batting`, `bowling`, `turningPoints`) validated with Zod; persisted in PostgreSQL `InningsSummary` + 24h Redis cache with singleflight lock | Shares `LLM_RPM_LIMIT=12` & `LLM_DAILY_LIMIT=450`; on-demand for completed innings (including older cycles after rollover); falls back cleanly to deterministic 3-highlight strip without overwriting saved AI summaries |

*Configuration & usage note:* Text AI features (Ask Match, chat moderation, innings summaries) read the model dynamically from `LLM_MODEL` (configured in the environment; no hardcoded text model default in source code). Commentary reads `COMMENTARY_LIVE_MODEL` (code default: `models/gemini-2.5-flash-native-audio-latest`). Token usage totals, API request counts, and billing costs are not recorded in this repository.

---

## Honest Limitations & Free-Tier Behavior

- **5-minute idle pause (`SIMULATOR_IDLE_PAUSE_MS=300000`):** While any WebSocket viewer is connected (or non-passive match API traffic arrives), the simulator drives `demo` continuously at `3000ms` start-to-start. After 5 minutes with no qualifying viewers, it pauses and releases its lock so Neon scales to zero and Upstash stays within 500k commands/month. Opening `/matches/demo` resumes cleanly from persisted PostgreSQL `nextSeq`. **UptimeRobot / `GET /api/health` monitoring:** pinging `/api/health` every 5 minutes helps keep the Render Free web container awake (preventing 15-min spin-down), but does **not** count as an active viewer and does **not** prevent the simulator's 5-minute idle pause.
- **Render Free cold starts:** Render Free sleeps after 15 minutes with zero inbound HTTP requests (~30–60s cold wake-up).
- **Single-instance production vs multi-instance code:** Production runs 1 Render Free service; multi-instance Redis Pub/Sub fan-out is verified locally (`wsMultiInstance.test.ts`).
- **Live production hardening (`d92ebea`):** `CommentaryWorker` now enforces `persistTimeoutMs` (`15_000ms`) and `maxOrderedBufferSize` on fast dispatch after a `2026-12-26T10:36Z` probe caught a hung persistence flush. `POST /simulate` (`60/60s` admin) and `/innings-history`+`/innings-summary` (`60/60s` IP) enforce Redis rate limits, WS broadcasts pre-serialize JSON once per room, and routes are wrapped in a React `ErrorBoundary`.
- **Transitive dependency advisories:** `pnpm audit --prod --audit-level=moderate` reports 2 high transitive advisories exclusively in the Prisma CLI dependency chain (`effect <=3.22.0` in `@prisma/config` and unused `mysql2 <=3.24.6`; this app uses PostgreSQL `@prisma/adapter-pg`). Zero runtime advisories were found.
- **Unverified physical-device checks:** Offline PWA install, Voice Ask Match microphone/TTS, and screen-reader AT tests remain manual checklist items (see [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md)).

---

## Documentation Index

- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — System design, diagrams, package boundaries, data model, and engineering trade-offs
- [docs/API.md](./docs/API.md) — Exact REST endpoint contracts, status codes, rate limits, and WebSocket event schemas
- [docs/DATABASE.md](./docs/DATABASE.md) — Prisma schema, indexes, SQL `CHECK` constraints, migrations, locking, outbox, and retention
- [docs/AI_AND_REALTIME.md](./docs/AI_AND_REALTIME.md) — Gemini Live pool, grounding validator, atomic CTE persistence, quotas, WS replay, and 50-client results
- [docs/KNOWN_LIMITATIONS.md](./docs/KNOWN_LIMITATIONS.md) — Implemented vs tested vs live vs disabled vs unverified breakdown
- [DEPLOYMENT.md](./DEPLOYMENT.md) — Zero-cost deployment guide for Vercel, Render, Neon, Upstash, and Google AI Studio
