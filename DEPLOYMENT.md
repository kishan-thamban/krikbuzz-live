# Krikbuzz Live — $0/Month Free-Tier Deployment Guide

This setup deploys the entire Krikbuzz Live stack with **zero monthly cost**, no trials that auto-convert to paid billing, and no credit card required for core hosting.

| Layer | Provider & Plan | Cost | Verified Key Limits |
|---|---|---|---|
| Frontend | **Vercel Hobby** | $0/mo | Personal/non-commercial use, 100 GB bandwidth/mo, public Production |
| API + WS + Worker | **Render Free Web Service** | $0/mo | 512 MB RAM, sleeps after **15 min idle**, ~30–60s cold wake-up |
| PostgreSQL | **Neon Free** | $0/mo | 1 GB storage, 100 CU-hours/mo, scales to zero after 5 min idle, **no 30-day expiry** |
| Redis | **Upstash Redis Free** | $0/mo | 250 MB storage, **500,000 commands/mo**, TLS (`rediss://`), supports Lua & pub/sub |
| AI (optional) | Unconfigured or free tier | $0/mo | Fail-closed (`503`) if omitted; see Section 5 for free providers |

> **Important honesty & availability limits:** This free-tier stack is **not always-on**. When Render Free sleeps after 15 minutes with no inbound traffic, the embedded simulator pauses and WebSocket connections drop. The first visitor triggers a ~30–60s wake-up (plus ~0.5s Neon resume); once awake, the simulator resumes from PostgreSQL, the outbox relay publishes missed events, and clients reconnect from their last received ball `seq`. Do **not** add artificial pingers or uptime-monitoring hacks to bypass Render sleep rules.

---

## 1. Create Neon Free PostgreSQL ($0/mo)

1. Sign up at [neon.tech](https://neon.tech) (no credit card required).
2. Create a new project (e.g., `krikbuzz-live`, PostgreSQL 17, region nearest your Render region).
3. Copy **both** connection strings from the Neon **Connect** dialog:
   - **Pooled connection** (`-pooler` hostname, `?sslmode=require`) → save for **`DATABASE_URL`** (runtime Prisma client).
   - **Direct connection** (no `-pooler`, port `5432`, `?sslmode=require`) → save for **`DIRECT_URL`** (`prisma migrate deploy` in `packages/db/prisma.config.ts`).

---

## 2. Create Upstash Redis Free ($0/mo)

1. Sign up at [upstash.com](https://upstash.com) (no credit card required).
2. Create a **Redis** database on the **Free** plan in the region nearest your Render region.
3. Copy the **TCP TLS URL** starting with `rediss://default:...` → save for **`REDIS_URL`**.
   - **Compatibility verified against codebase:**
     - `ioredis` connects with explicit `tls: {}` when `REDIS_URL` starts with `rediss://`.
     - Subscriber connection uses `maxRetriesPerRequest: null` so brief TLS resets resubscribe cleanly.
     - All Lua scripts (`leaderLock.ts` renew/release and `rateLimit.ts` atomic fixed-window) are **single-key `EVAL`**, fully compatible with Upstash.
     - Outbox relay claims from **PostgreSQL**, not Redis (0 idle Redis commands).
     - At `SIMULATOR_INTERVAL_MS=3000`, the active demo consumes ~2 Redis commands/ball (`EVAL` lock renew + `PUBLISH`) = **~2,400 commands/hour while awake** (~200+ hours/month inside Upstash's 500,000 command/month cap).

---

## 3. Deploy Combined API + WebSocket + Worker on Render Free ($0/mo)

1. Sign in to [render.com](https://render.com) with GitHub (Free Hobby workspace — do **not** enter a card or select Starter).
2. Click **New → Blueprint** and select `kishan-thamban/krikbuzz-live` (`main` branch). It reads [`render.yaml`](./render.yaml) and creates **one Free Web Service** (`krikbuzz-api`).
   - Confirm the plan is **`Free`** (`$0/mo`) and no database, Key Value, or separate Background Worker is listed.
3. In the Render dashboard for `krikbuzz-api`, fill in the `sync: false` environment variables:
   - `DATABASE_URL` = Neon **pooled** URL (`-pooler`)
   - `DIRECT_URL` = Neon **direct** URL (no `-pooler`)
   - `REDIS_URL` = Upstash **TLS** URL (`rediss://...`)
   - `CORS_ORIGIN` = temporary placeholder `http://localhost:5173` (update right after Step 4 with your exact Vercel URL)
4. Trigger deploy. On startup, Render runs:
   - `buildCommand`: installs dependencies, generates Prisma client, builds `@krikbuzz/shared`, `@krikbuzz/db`, `@krikbuzz/worker`, and `@krikbuzz/api`.
   - `startCommand`: runs `prisma migrate deploy` (using `DIRECT_URL`), idempotent `seed.js` (ensuring `demo` exists without resetting state), and starts `apps/api/dist/index.js` on `0.0.0.0:$PORT` with `EMBED_WORKER=true`.
5. Note your Render public URL: `https://<your-service>.onrender.com`.
   - Verify `https://<your-service>.onrender.com/api/health` returns `{"status":"ok"}`.
   - Verify `https://<your-service>.onrender.com/api/health/details` returns `database: "connected"`, `redis: "connected"`, and `worker.running: true`.

---

## 4. Deploy Public Frontend on Vercel Hobby ($0/mo)

1. Sign in to [vercel.com](https://vercel.com) with GitHub (select **Hobby** personal plan — `$0/mo`).
2. Click **Add New → Project** and import `kishan-thamban/krikbuzz-live`.
3. Configure:
   - **Production Branch:** `main`
   - **Root Directory:** `apps/web`
   - **Framework Preset:** `Vite`
   - **Install Command:** `pnpm install --frozen-lockfile`
   - **Build Command:** `pnpm --filter @krikbuzz/shared build && pnpm --filter web build`
   - **Output Directory:** `dist`
4. Add **public** environment variables (never put secrets in `VITE_*`):
   - `VITE_API_BASE_URL` = `https://<your-service>.onrender.com`
   - `VITE_WS_BASE_URL` = `wss://<your-service>.onrender.com`
5. Deploy, then verify **Project Settings → Deployment Protection** is set to **Standard Protection** (Production is **public** with no Vercel login required; only preview URLs require login).
6. Go back to **Render → `krikbuzz-api` → Environment** and set **`CORS_ORIGIN`** to your exact Vercel URL (e.g. `https://krikbuzz-live.vercel.app`, no trailing slash). Render will redeploy automatically.

---

## 5. Optional $0 AI Providers (Leave Unconfigured for Pure Match Centre)

The core scoreboard, WebSocket feed, predictions, leaderboard, and auth work with zero AI keys. Without keys, chat moderation safely fails closed (`503`) and Ask the Match returns `503`.

If you want to enable AI at $0/month (no card required on standard free tiers; verify current quotas in each console):
- **Groq** (`https://api.groq.com/openai/v1`): OpenAI-compatible; free tier offers ~30 RPM / ~1,000 RPD on open models (tight TPM caps).
- **Google AI Studio / Gemini** (OpenAI-compatible endpoint): Free tier on Flash / Flash-Lite models; note free-tier inputs may be used for model improvement (do not send PII).
- **OpenRouter** (`https://openrouter.ai/api/v1`): `:free` models default to ~20 RPM / ~50 RPD without a credit deposit.

To enable in Render dashboard (never commit keys):
1. Set `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` on `krikbuzz-api`.
2. Set `MODERATION_PROVIDER=llm` (enables chat moderation + Ask the Match).
3. Optionally set `COMMENTARY_ENABLED=true` (recommended only with enough RPD quota, since at `SIMULATOR_INTERVAL_MS=3000` an awake simulator generates up to 20 balls/min; keep `false` on tight 50 RPD quotas).

---

## 6. Zero-Cost & Post-Deploy Checklist

- [ ] No credit card attached on Render, Neon, Upstash, or Vercel (no accidental upgrades).
- [ ] Only **1** Render service exists: `krikbuzz-api` on plan **`Free`**.
- [ ] Incognito browser opens `https://<your-app>.vercel.app` directly (no Vercel login gate).
- [ ] Direct refresh on `/matches/demo` loads cleanly (`vercel.json` SPA rewrite).
- [ ] `GET /api/health` → `200 {"status":"ok"}`.
- [ ] `GET /api/health/details` → `200` with `database: "connected"`, `redis: "connected"`, `worker.running: true`.
- [ ] Live score advances automatically over `wss://` without page refresh.
- [ ] Signup, login, prediction submit/lock/settlement/leaderboard work.
- [ ] Chat returns `503` fail-closed (or `201`/`422` if free LLM configured) and `GET /api/matches/demo/chat` persists approved history across refresh.
- [ ] Ask the Match returns `503` (or grounded answer if free LLM configured).
- [ ] After Render sleeps (15 min idle), opening `/matches/demo` wakes the service, resumes simulation from Neon PostgreSQL, and catches up missed deliveries in order.
- [ ] Clean up any smoke-test user account after testing.
