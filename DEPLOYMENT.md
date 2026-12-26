# Krikbuzz Live — $0/Month Free-Tier Deployment Guide

This guide documents the zero-cost deployment architecture across Vercel Hobby, Render Free, Neon Free PostgreSQL, Upstash Redis Free, and Google AI Studio free tier. No paid plans or auto-converting trials are required.

| Layer | Provider & Plan | Cost | Verified Key Limits |
|---|---|---|---|
| Frontend | **Vercel Hobby** | $0/mo | Personal/non-commercial use, 100 GB bandwidth/mo, public Production |
| API + WS + Worker | **Render Free Web Service** | $0/mo | 750 workspace hrs/mo, 512 MB RAM, sleeps after **15 min idle**, ~30–60s cold wake-up |
| PostgreSQL | **Neon Free** | $0/mo | 1 GB storage, 100 CU-hrs/mo, scales to zero after 5 min idle, no 30-day expiry |
| Redis | **Upstash Redis Free** | $0/mo | 250 MB storage, **500,000 commands/mo**, TLS (`rediss://`), supports Lua & Pub/Sub |
| AI | **Google AI Studio Free Tier** | $0/mo | No Cloud Billing attached; hard-stops with HTTP `429` instead of charging |

---

## Live Production URLs & Current Verified Status

- **Frontend:** https://krikbuzz-live-snowy-seven.vercel.app/
- **API / WebSocket:** https://krikbuzz-api-w4bw.onrender.com (`wss://krikbuzz-api-w4bw.onrender.com/ws`)
- **Latest verified `GET /api/capabilities` & `/api/push/config` (2026-12-26T10:36Z):**
  ```json
  { "chatModeration": true, "askMatch": true, "commentary": true, "wicketPush": true }
  ```
  - **Every-ball AI commentary (`commentary: true`):** Enabled via Gemini Live 3-session pool. *(A live persistence-hang deadlock observed at `seq=12058` prompted adding `persistTimeoutMs = 15_000ms` and `maxOrderedBufferSize` enforcement in `tryFastDispatchBall()`; re-verify after redeploying this commit.)*
  - **Ask the Match (`askMatch: true`):** **Verified live in production** via Gemini 3.1 Flash Lite (`POST /api/matches/demo/ask` returned grounded `200`).
  - **Chat moderation (`chatModeration: true`):** **Enabled in production** (`GET /api/matches/demo/chat` returns `1` persisted approved message).
  - **Wicket Web Push (`wicketPush: true`):** **Enabled in production** (`/api/push/config` returns `enabled: true` with a valid 87-char P-256 public key).
  - **Persistent AI innings summaries (`f54a3da`):** **Verified live in production** (`GET /api/matches/demo/innings-history` returned `activeCycle: 54`, `cycle 53 inn 1: completed_with_summary`; `GET .../innings-summary?innings=1&cycle=53` returned `status: "ready"`, `source: "ai"`, `persisted: true`, `hasHeadline: true`, `hasScorecard: true`).
  - **Security headers & edge probes:** Helmet headers (`CSP`, `COOP`, `CORP`, `Referrer-Policy`, `HSTS`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`) verified live; unauth `POST /simulate` → `401`, unknown match → `404`, negative `?since=-5` → `400`.

---

## Render Blueprint & Free-Tier Behavior

[`render.yaml`](./render.yaml) intentionally deploys **one** Render Free Web Service with `EMBED_WORKER=true` (API + WebSocket hub + simulator + outbox relay + settlement + commentary worker in a single Node.js process).

- **Start-time migrations:** Render Free does **not** support `preDeployCommand` (paid plans only). `startCommand` runs:
  ```bash
  pnpm --filter @krikbuzz/db db:deploy && node apps/api/dist/scripts/seed.js && node apps/api/dist/index.js
  ```
  Running `db:deploy` in `startCommand` ensures failed/canceled builds never mutate production tables.
- **Render Free cold starts:** After 15 minutes with no inbound HTTP traffic, Render sleeps the container (~30–60s cold wake-up on the next request).
- **Five-minute idle pause (`SIMULATOR_IDLE_PAUSE_MS=300000`):** After 5 minutes with no active WebSocket clients or non-passive match API traffic, the simulator pauses, releases its Redis leader lock, pauses commentary/push polling, and lets Neon scale to zero while cutting Upstash usage to zero.
  - **What resumes the simulator:** Opening `/matches/demo` (hits `GET /api/matches/demo` and opens `/ws?matchId=demo&since=...`), or any match mutation (`POST`).
  - **What does NOT wake or keep it active:** `GET /api/health`, `GET /api/health/details`, `GET /api/capabilities`, `GET /api/matches` (homepage poll), and `GET /api/matches/:id/balls` (passive read). External `GET /api/health` uptime polling does **not** prevent idle pause.

---

## Environment Variables Reference (Names & Safe Defaults Only)

Never commit `.env` files, API keys, passwords, database URLs, or VAPID private keys. Configure `sync: false` secrets exclusively inside the Render dashboard.

### Core API, Database, Redis & Auth

| Variable | `render.yaml` / Safe Default | Notes |
|---|---|---|
| `NODE_ENV` | `production` | Runtime mode |
| `PORT` | *(Render-injected)* / `4000` local | HTTP + WebSocket port |
| `TRUST_PROXY` | `"1"` | Required behind Render proxy for accurate `req.ip` rate limits |
| `EMBED_WORKER` | `"true"` | Runs background worker inside the API process |
| `DATABASE_URL` | `sync: false` | Neon **pooled** URL (`-pooler`, `?sslmode=require`) |
| `DIRECT_URL` | `sync: false` | Neon **direct** URL (unpooled, port `5432`) for `prisma migrate deploy` |
| `REDIS_URL` | `sync: false` | Upstash TLS URL (`rediss://...`) |
| `JWT_SECRET` | `generateValue: true` | `>= 32` chars random secret |
| `JWT_EXPIRES_IN` | `24h` | JWT lifetime |
| `CORS_ORIGIN` | `sync: false` | Exact Vercel URL (`https://...vercel.app`, no trailing slash) |
| `AUTH_SIGNUP_RATE_LIMIT` / `AUTH_LOGIN_RATE_LIMIT` / `AUTH_LOGIN_FAIL_LIMIT` / `AUTH_RATE_WINDOW_SEC` | `10` / `20` / `10` / `900` | Atomic Redis Lua auth limits |

### Simulator, Outbox, Settlement & Retention

| Variable | `render.yaml` / Code Default | Notes |
|---|---|---|
| `DEMO_MATCH_ID` | `demo` | Auto-looping match ID |
| `SIMULATOR_INTERVAL_MS` | `"3000"` (`2500` code default) | Start-to-start cadence |
| `SIMULATOR_LOCK_TTL_MS` | `"30000"` | Redis lease TTL (renews every ~15s) |
| `SIMULATOR_IDLE_PAUSE_MS` | `"300000"` (`0` code default) | 5-min idle pause for $0/mo budget |
| `OUTBOX_POLL_INTERVAL_MS` | `"10000"` | Fallback poll; `relay.nudge()` handles live sub-second delivery |
| `OUTBOX_LEASE_SECONDS` | `"30"` | Outbox claim lease duration |
| `OUTBOX_MAX_ATTEMPTS` | `"10"` | Exponential backoff up to `FAILED` |
| `OUTBOX_BACKOFF_BASE_MS` | `"2000"` | Base retry backoff (capped at 300s) |
| `OUTBOX_RETENTION_DAYS` | `"7"` | `PUBLISHED` outbox auto-prune age |
| `RECONCILE_INTERVAL_MS` | `"120000"` | Periodic crash-recovery settlement sweep |
| `BALL_RETENTION_ENABLED` | `false` (code default) | Opt-in historical `Ball` pruning; keep `false` unless intentionally enabled |
| `BALL_RETENTION_DAYS` / `BALL_RETENTION_KEEP_COMPLETED_CYCLES` / `BALL_RETENTION_BATCH_SIZE` | `7` / `1` / `500` | Used only if `BALL_RETENTION_ENABLED=true` |

### AI Services & Shared Quotas

| Variable | `render.yaml` / Code Default | Notes |
|---|---|---|
| `LLM_BASE_URL` | `sync: false` | e.g. `https://generativelanguage.googleapis.com/v1beta/openai` |
| `LLM_API_KEY` | `sync: false` | Google AI Studio key (**no Cloud Billing linked**) — secret |
| `LLM_MODEL` | `sync: false` | e.g. `gemini-3.1-flash-lite` |
| `LLM_TIMEOUT_MS` | `"5000"` | Request timeout |
| `LLM_REASONING_EFFORT` | *(omitted)* | Optional; `minimal` for Gemini 3.1 Flash Lite |
| `LLM_RPM_LIMIT` | `12` | Shared atomic Redis RPM cap (Ask Match + moderation) |
| `LLM_DAILY_LIMIT` | `450` | Shared UTC-day RPD cap (Ask Match + moderation) |
| `ASK_RATE_LIMIT` / `ASK_RATE_WINDOW_SEC` / `ASK_DAILY_LIMIT` | `"10"` / `"60"` / `200` | Per-IP + daily Ask Match cap preserving headroom for moderation |
| `MODERATION_PROVIDER` | `unconfigured` (**set `llm` in Render**) | Enables `LlmModerationProvider` using existing `LLM_*` vars |
| `MODERATION_TIMEOUT_MS` | `"3000"` | Timeout before fail-closed `503` |
| `COMMENTARY_ENABLED` | `"false"` in `render.yaml` (`true` verified on live Render) | Enable via Render dashboard override when `LLM_API_KEY` is set |
| `COMMENTARY_PROVIDER` | `gemini-live` | `gemini-live` or `openai-compatible` |
| `COMMENTARY_LIVE_MODEL` | `models/gemini-2.5-flash-native-audio-latest` | Live API model ID |
| `COMMENTARY_LIVE_POOL_SIZE` | `3` | Concurrent persistent Live sessions (`1`–`5`) |
| `COMMENTARY_LIVE_ROTATE_AFTER` | `10` | Fresh state rotation interval per session |
| `COMMENTARY_LIVE_TIMEOUT_MS` | `15000` | Per-turn timeout |
| `COMMENTARY_POLL_INTERVAL_MS` / `COMMENTARY_BATCH_SIZE` / `COMMENTARY_RETRY_BASE_MS` | `"3000"` / `"3"` / `"5000"` (`render.yaml`) | Worker polling & backoff overrides |

### Optional Web Push (VAPID)

| Variable | `render.yaml` / Code Default | Notes |
|---|---|---|
| `WEB_PUSH_ENABLED` | `"false"` | Currently `false` in production |
| `VAPID_PUBLIC_KEY` | `sync: false` | Safe to expose via `/api/push/config` |
| `VAPID_PRIVATE_KEY` | `sync: false` | **Secret** — never commit or expose |
| `VAPID_SUBJECT` | `sync: false` | `mailto:` or `https://` URI |

Generate keys locally when ready: `npx web-push generate-vapid-keys`.

### Optional Seed Variables (Local/Initial Setup)

- `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_NAME`
- `SEED_FAN_EMAIL`, `SEED_FAN_PASSWORD`, `SEED_FAN_NAME`

---

## Deployment Steps

### 1. Neon Free PostgreSQL
Create a PostgreSQL 17 project (`0.25 CU` min, scale-to-zero after 5 min) and record the **pooled** URL (`DATABASE_URL`) and **direct** URL (`DIRECT_URL`).

### 2. Upstash Redis Free
Create a free Redis database in the region closest to Render and record the TLS TCP URL (`rediss://...`) as `REDIS_URL`.

### 3. Render Free Web Service
Import `kishan-thamban/krikbuzz-live` (`main`) via Blueprint (`render.yaml`). Verify **one** `Free` web service (`krikbuzz-api`) is created. Populate `sync: false` variables in the Render dashboard.

### 4. Vercel Hobby Frontend
Import the repo with:
- **Root Directory:** `apps/web`
- **Install Command:** `pnpm install --frozen-lockfile`
- **Build Command:** `pnpm --filter @krikbuzz/shared build && pnpm --filter web build`
- **Output Directory:** `dist`
- **Public Env Vars:** `VITE_API_BASE_URL` (`https://<api>.onrender.com`) and `VITE_WS_BASE_URL` (`wss://<api>.onrender.com`).

Ensure Vercel Deployment Protection allows public Production access, then set `CORS_ORIGIN` on Render to the exact Vercel URL (no trailing slash).

---

## Post-Deployment Verification Checklist

```powershell
# 1. Health & capabilities
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/health
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/health/details
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/capabilities

# 2. Demo match & leaderboard
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/matches
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/matches/demo
curl.exe -sS https://krikbuzz-api-w4bw.onrender.com/api/matches/demo/leaderboard
```

Verify:
- `GET /api/health` → `200 {"status":"ok"}`.
- `GET /api/health/details` → `database: "connected"`, `redis: "connected"`, `failedOutboxCount: 0`, `worker.running: true`, and `worker.commentary` present (never omitted when `commentaryEnabled: true`).
- Opening `https://krikbuzz-live-snowy-seven.vercel.app/matches/demo` wakes the simulator if idle-paused, renders the live scoreboard, advances balls every ~3s over `wss://`, and attaches AI commentary live.
- **After manually setting `MODERATION_PROVIDER=llm` on Render:** confirm `GET /api/capabilities` returns `"chatModeration": true`, a benign authenticated chat message returns `201` (persisted & broadcast), and an abusive message returns `422` (never persisted or broadcast).
