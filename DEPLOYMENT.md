# Krikbuzz Live — $0/Month Free-Tier Deployment Guide

This setup deploys the entire Krikbuzz Live stack with **zero monthly cost**, no trials that auto-convert to paid billing, and no credit card required for core hosting.

| Layer | Provider & Plan | Cost | Verified Key Limits |
|---|---|---|---|
| Frontend | **Vercel Hobby** | $0/mo | Personal/non-commercial use only, 100 GB bandwidth/mo, public Production |
| API + WS + Worker | **Render Free Web Service** | $0/mo | 750 workspace hrs/mo, 512 MB RAM, sleeps after **15 min idle**, ~30–60s cold wake-up |
| PostgreSQL | **Neon Free** | $0/mo | 1 GB storage, 100 CU-hours/mo, scales to zero after 5 min idle, **no 30-day expiry** |
| Redis | **Upstash Redis Free** | $0/mo | 250 MB storage, **500,000 commands/mo**, TLS (`rediss://`), supports Lua & pub/sub |
| AI (optional) | Unconfigured or free tier | $0/mo | Fail-closed (`503`) if omitted; see Section 5 |

---

## Revised Monthly Quota Estimates (After Optimizations)

Optimizations enabled in [`render.yaml`](./render.yaml):
- `SIMULATOR_LOCK_TTL_MS=30000` (renews at ~`TTL/2` = **15s** instead of every 3s ball → **80% fewer lock `EVAL`s**, **1.2 cmds/ball** baseline).
- `OUTBOX_POLL_INTERVAL_MS=10000` (10s fallback poll; immediate `relay.nudge()` keeps live latency sub-second while cutting idle SQL polling **20×**).
- `RECONCILE_INTERVAL_MS=120000` (2-min crash-recovery sweep; normal settlement still happens synchronously on the 6th legal ball).
- `ensureDemoMatchExists()` runs **once per leadership acquisition** (with automatic recovery on `MatchNotFoundError`).
- `SIMULATOR_IDLE_PAUSE_MS=300000` (pauses simulation, releases lock, and skips background SQL polling after 5 min with no viewers or match API traffic, allowing Neon to scale to zero and dropping Upstash usage to **0 cmds/hr**).

Baseline **active viewer** usage (30 days/mo, `COMMENTARY_ENABLED=false`, Neon @ **0.25 CU**, +~10% auth/chat/WS overhead):

| Active Viewing Hours / Day (hrs/mo) | Upstash Redis Cmds/mo *(cap: 500k)* | Neon Compute CU-hrs/mo *(cap: 100 @ 0.25 CU)* | Neon Queries/mo | Neon `Ball` Growth/mo *(cap: 1 GB)* | Render Free Hrs/mo *(cap: 750)* |
|---|---:|---:|---:|---:|---:|
| **2 hrs/day** (60 hrs/mo) | **~95k** (19% — Safe) | **15 CU-hrs** (15% — Safe) | ~110k | ~72k rows (~40–60 MB) | 60 hrs (8%) |
| **4 hrs/day** (120 hrs/mo) | **~190k** (38% — Safe) | **30 CU-hrs** (30% — Safe) | ~220k | ~144k rows (~80–120 MB) | 120 hrs (16%) |
| **8 hrs/day** (240 hrs/mo) | **~380k** (76% — Safe) | **60 CU-hrs** (60% — Safe*) | ~440k | ~288k rows (~160–240 MB) | 240 hrs (32%) |
| **12 hrs/day** (360 hrs/mo) | **~570k** (**114% — OVER**) | **90 CU-hrs** (**90% — Risky***) | ~660k | ~432k rows (~240–360 MB) | 360 hrs (48%) |

*\*If Neon autoscales above 0.25 CU (e.g., 0.5 CU), CU-hour consumption doubles.*  
*If zero viewers are connected, all background polling and Redis lock renewals pause after 5 minutes — dropping burn to **0 Redis cmds/hr** and letting Neon scale to zero.*

### Known Operational Limits (Honest Expectations)
- **Not always-on:** Render Free sleeps after 15 minutes with no inbound traffic (~30–60s cold wake-up). No pingers/keep-alive hacks are used.
- **Cold-start migrations:** Render Free does **not** support `preDeployCommand` (paid plans only). Moving `prisma migrate deploy` into `buildCommand` would mutate production tables even when a build later fails or is canceled, so `render.yaml` intentionally keeps `pnpm --filter @krikbuzz/db db:deploy` in `startCommand` (adds ~5–12s and transient RAM spike on cold wake-up).
- **One forgotten browser tab:** Keeping a tab open on `/matches/demo` holds an active WebSocket connection, keeping the simulator awake (consuming Neon + Upstash quotas).
- **Unbounded `Ball` history:** `OutboxEvent` published rows auto-prune after 7 days, whereas `Ball` rows persist across demo cycles (~40–60 MB/mo at 2 hrs/day). Periodically archive old cycles if storage approaches 500 MB.
- **Metrics observability:** `GET /api/health/details` exposes safe in-memory `worker.metrics` (`ballsAppended`, `lockAcquires`, `lockRenewals`, `idlePauses`, `idleResumes`, `matchRecoveries`, `outboxPolls`, `outboxPublished`, `reconcileRuns`) with zero secrets. `GET /api/health` remains strictly `200 {"status":"ok"}`.

---

## 1. Create Neon Free PostgreSQL ($0/mo)

1. Sign up at [neon.tech](https://neon.tech) (no credit card required).
2. Create a PostgreSQL 17 project (e.g., `krikbuzz-live`, region nearest your Render region).
3. In **Settings → Compute**, ensure minimum compute size is **`0.25 CU`** (lowest CU-hr burn) and scale-to-zero after 5 minutes is enabled.
4. Copy **both** connection strings from **Connect**:
   - **Pooled** (`-pooler` hostname, `?sslmode=require`) → **`DATABASE_URL`**
   - **Direct** (no `-pooler`, port `5432`, `?sslmode=require`) → **`DIRECT_URL`** (used by `prisma migrate deploy` in `packages/db/prisma.config.ts`)

## 2. Create Upstash Redis Free ($0/mo)

1. Sign up at [upstash.com](https://upstash.com) (no credit card required).
2. Create a **Redis** database on the **Free** plan in the region nearest your Render region.
3. Copy the **TCP TLS URL** (`rediss://default:...`) → **`REDIS_URL`**.
   - `ioredis` connects with explicit `tls: {}` on `rediss://`; `redisSub` uses `maxRetriesPerRequest: null` for safe resubscription after brief TLS resets.
   - All Lua scripts (`leaderLock.ts`, `rateLimit.ts`) are single-key `EVAL`, fully compatible with Upstash.

## 3. Deploy Combined API + WebSocket + Worker on Render Free ($0/mo)

1. Sign in to [render.com](https://render.com) with GitHub (Free Hobby workspace, no card).
2. Click **New → Blueprint** → select `kishan-thamban/krikbuzz-live` (`main`). Verify **only 1 service** (`krikbuzz-api`, plan **`Free`**) is created.
3. Fill in the `sync: false` env vars in the Render dashboard:
   - `DATABASE_URL` = Neon pooled URL
   - `DIRECT_URL` = Neon direct URL
   - `REDIS_URL` = Upstash `rediss://...` TLS URL
   - `CORS_ORIGIN` = temporary `http://localhost:5173` (update right after Step 4)
4. Deploy and note `https://<your-service>.onrender.com`.
   - `GET /api/health` → `200 {"status":"ok"}`
   - `GET /api/health/details` → `database: "connected"`, `redis: "connected"`, `worker.running: true`, plus `worker.metrics`.

## 4. Deploy Public Frontend on Vercel Hobby ($0/mo)

1. Sign in to [vercel.com](https://vercel.com) with GitHub (**Hobby** personal plan, `$0/mo`).
2. **Add New → Project** → import `kishan-thamban/krikbuzz-live` (`main`):
   - **Root Directory:** `apps/web`
   - **Framework Preset:** `Vite`
   - **Install Command:** `pnpm install --frozen-lockfile`
   - **Build Command:** `pnpm --filter @krikbuzz/shared build && pnpm --filter web build`
   - **Output Directory:** `dist`
3. Add **public** env vars (never put secrets in `VITE_*`):
   - `VITE_API_BASE_URL` = `https://<your-service>.onrender.com`
   - `VITE_WS_BASE_URL` = `wss://<your-service>.onrender.com`
4. Verify **Settings → Deployment Protection → Standard Protection** so Production is **public** with no Vercel login gate.
5. Update **`CORS_ORIGIN`** on Render `krikbuzz-api` to your exact Vercel URL (`https://...vercel.app`, no trailing slash).

## 5. Optional $0 AI Providers (Core Match Centre Needs None)

Without LLM credentials, chat moderation safely fails closed (`503`) and Ask the Match returns `503`.

### Recommended Free-Tier Target: Google Gemini 3.1 Flash Lite (Google AI Studio)
- **Base URL:** `https://generativelanguage.googleapis.com/v1beta/openai` (`LlmClient` appends `/chat/completions`)
- **Model ID:** `gemini-3.1-flash-lite`
- **Confirmed free-tier quota:** **15 RPM**, **250,000 TPM**, **500 RPD** *(verify live quotas in Google AI Studio if Google updates them)*
- **Billing safety ($0 guarantee):** Create the API key inside a Google AI Studio project with **no Cloud Billing account, paid tier, or payment method linked**. Without billing attached, exceeding quota hard-stops with HTTP `429` instead of ever generating charges.
- **Secret handling:** Store `LLM_API_KEY` **only** as a Render dashboard secret — never commit it to Git, place it in `VITE_*`, or expose it to the frontend.
- **Thinking budget (`LLM_REASONING_EFFORT`):** Optional env var (default **omitted** so non-Gemini providers are unaffected). For `gemini-3.1-flash-lite`, setting `LLM_REASONING_EFFORT=minimal` maps to Gemini's `thinking_level: minimal` via the OpenAI-compatible `reasoning_effort` parameter. Verify against your live key on first smoke test, because support for `"minimal"` varies by model family and proxy version. Internal reasoning/thought summaries are never exposed (`LlmClient` reads `choices[0].message.content` only).
- **Keep `COMMENTARY_ENABLED=false`:** The live demo simulator emits 1 ball every `3s` (~**20 RPM / 1,200 balls/hour**), which exceeds both **15 RPM** and the entire **500 RPD** budget in ~25 minutes. Enable `MODERATION_PROVIDER=llm` and Ask the Match only; keep commentary disabled unless you have a dedicated higher-quota provider or explicit throttling.
- **Shared RPM + daily LLM budgets:** All API-side LLM calls (Ask Match + chat moderation) share an atomic Redis Lua guard with conservative defaults **`LLM_RPM_LIMIT=12`** (below 15 RPM) and **`LLM_DAILY_LIMIT=450`** (leaving 50 RPD headroom below 500 RPD), plus **`ASK_DAILY_LIMIT=200`** (plus `ASK_RATE_LIMIT=10` / `60s` per IP) so Ask Match cannot exhaust chat moderation's daily headroom. Neither Ask Match nor moderation performs automatic LLM retries that multiply quota usage, and both fail closed if Redis is unavailable or quota is exhausted.
- **Privacy note:** Free-tier Google AI Studio prompts may be used by Google to improve models; Krikbuzz Live never sends emails, passwords, tokens, or PII in LLM prompts.

Alternative free-tier OpenAI-compatible options (verify current quotas before enabling):
- **Groq** (`https://api.groq.com/openai/v1`)
- **OpenRouter** (`https://openrouter.ai/api/v1`, `:free` models)

Render environment variables to enable **Moderation + Ask Match only** (leave `COMMENTARY_ENABLED=false`):
- `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`
- `LLM_API_KEY=<set only in Render secrets>`
- `LLM_MODEL=gemini-3.1-flash-lite`
- `LLM_REASONING_EFFORT=minimal` *(optional; omit if your model/provider rejects it)*
- `LLM_TIMEOUT_MS=5000`
- `MODERATION_PROVIDER=llm`
- `MODERATION_TIMEOUT_MS=5000`
- `ASK_RATE_LIMIT=10`
- `ASK_RATE_WINDOW_SEC=60`
- `ASK_DAILY_LIMIT=200`
- `LLM_RPM_LIMIT=12`
- `LLM_DAILY_LIMIT=450`
- `COMMENTARY_ENABLED=false`

## 6. Zero-Cost & Post-Deploy Checklist

- [ ] No credit card attached on Render, Neon, Upstash, or Vercel.
- [ ] Only **1** Render service exists: `krikbuzz-api` on plan **`Free`**.
- [ ] Neon min compute set to **`0.25 CU`**.
- [ ] Incognito browser opens `https://<your-app>.vercel.app` directly (no Vercel login).
- [ ] Direct refresh on `/matches/demo` loads cleanly (`vercel.json` SPA rewrite).
- [ ] Live score advances over `wss://` without refresh; chat history survives refresh.
- [ ] After 5 min with no viewers, `worker.paused` flips to `true` and Neon can scale to zero.
- [ ] Opening `/matches/demo` resumes simulation cleanly from PostgreSQL without losing `seq`.
- [ ] Smoke-test user cleaned up after testing.

## Optional: Background Wicket Push Notifications (VAPID, $0/month)

Standard browser Web Push is implemented and **disabled by default** (`WEB_PUSH_ENABLED=false`). No paid notification provider is required.

### Generate VAPID keys securely (locally, never commit them)

```powershell
npx web-push generate-vapid-keys
```

### Enable in Render (only when approved)

Set these environment variables in the Render dashboard (`VAPID_PRIVATE_KEY` must remain secret):

| Variable | Value |
| --- | --- |
| `WEB_PUSH_ENABLED` | `true` |
| `VAPID_PUBLIC_KEY` | Generated public key (safe to expose via `/api/push/config`) |
| `VAPID_PRIVATE_KEY` | Generated private key (**secret** — never commit or expose) |
| `VAPID_SUBJECT` | `mailto:you@example.com` or your `https://` app URL |

Note:
- Run both additive Prisma migrations (`20261225113000_add_web_push` and `20261225114500_push_delivery_lease`) before enabling (`prisma migrate deploy` runs automatically on Render startup via `startCommand`).
- While `WEB_PUSH_ENABLED=false`, `GET /api/push/config` returns `{ "enabled": false, "publicKey": null }`, `POST /api/matches/:id/push-subscriptions` returns `503`, and the frontend never requests notification permission.
- Expired/revoked browser endpoints (`404` / `410`) are automatically deleted from PostgreSQL by the worker.
