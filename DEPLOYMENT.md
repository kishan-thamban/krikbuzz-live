# Krikbuzz Live — Production Deployment Guide

This guide deploys the pnpm monorepo using **Vercel** (frontend) and **Render** (API + WebSocket hub, background worker, PostgreSQL 17, and Redis-compatible Key Value).

> **Cost & Free-Tier Notice (verified December 2026)**
>
> - **Vercel Hobby (`$0/mo`):** Non-commercial/personal use, 100 GB bandwidth/mo. Standard Deployment Protection keeps **Production publicly accessible** without Vercel login while locking preview branches.
> - **Render Always-On Stack (`~$30/mo` on `$0/mo` Hobby workspace):**
>   - `krikbuzz-api` Web Service (`starter`): **$7/mo** (always-on; Free tier spins down after 15m inactivity and drops WebSockets).
>   - `krikbuzz-worker` Background Worker (`starter`): **$7/mo** (Render has no free Background Worker tier).
>   - `krikbuzz-postgres` PostgreSQL 17 (`basic-256mb`): **$6/mo** + `$0.30/GB/mo` storage with automated backups (Free Postgres expires after 30 days).
>   - `krikbuzz-redis` Key Value (`starter`, 256 MB): **$10/mo** (`noeviction`, private network only).

## 1. Environment Variables Matrix

Never commit real credentials. Never put private secrets in `VITE_*` variables.

### `krikbuzz-api` (Render Web Service)

| Variable | Value / Source | Required |
|---|---|---|
| `NODE_ENV` | `production` | Yes |
| `PORT` | `10000` (Render default) | Yes |
| `TRUST_PROXY` | `1` (single proxy hop for accurate rate-limit IPs) | Yes |
| `DATABASE_URL` | Private connection string from `krikbuzz-postgres` | Yes |
| `REDIS_URL` | Private connection string from `krikbuzz-redis` | Yes |
| `JWT_SECRET` | Auto-generated ≥32-char secret (`generateValue: true`) | Yes |
| `JWT_EXPIRES_IN` | `24h` | No |
| `CORS_ORIGIN` | Exact Vercel production origin(s), comma-separated (e.g. `https://krikbuzz-live.vercel.app`) | Yes |
| `MODERATION_PROVIDER` | `unconfigured` (fail-closed `503`) or `llm` | No |
| `MODERATION_TIMEOUT_MS` | `3000` | No |
| `LLM_BASE_URL` | OpenAI-compatible API base URL | If AI enabled |
| `LLM_API_KEY` | Provider API key (secret dashboard only) | If AI enabled |
| `LLM_MODEL` | Model name | If AI enabled |
| `LLM_TIMEOUT_MS` | `5000` | No |
| `ASK_RATE_LIMIT` / `ASK_RATE_WINDOW_SEC` | `10` / `60` | No |

### `krikbuzz-worker` (Render Background Worker)

| Variable | Value / Source | Required |
|---|---|---|
| `NODE_ENV` | `production` | Yes |
| `DATABASE_URL` | Private connection string from `krikbuzz-postgres` | Yes |
| `REDIS_URL` | Private connection string from `krikbuzz-redis` | Yes |
| `DEMO_MATCH_ID` | `demo` | No |
| `SIMULATOR_INTERVAL_MS` | `2500` | No |
| `SIMULATOR_LOCK_TTL_MS` | `10000` | No |
| `OUTBOX_POLL_INTERVAL_MS` | `250` | No |
| `OUTBOX_LEASE_SECONDS` | `30` | No |
| `OUTBOX_MAX_ATTEMPTS` | `5` | No |
| `OUTBOX_BACKOFF_BASE_MS` | `500` | No |
| `OUTBOX_RETENTION_DAYS` | `7` | No |
| `COMMENTARY_ENABLED` | `false` (set `true` only when `LLM_*` are set) | No |
| `COMMENTARY_POLL_INTERVAL_MS` | `1000` | No |
| `COMMENTARY_BATCH_SIZE` | `5` | No |
| `COMMENTARY_RETRY_BASE_MS` | `2000` | No |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | Same provider settings as API | If commentary enabled |
| `LLM_TIMEOUT_MS` | `5000` | No |

### Frontend (Vercel)

| Variable | Example Value |
|---|---|
| `VITE_API_BASE_URL` | `https://krikbuzz-api.onrender.com` |
| `VITE_WS_BASE_URL` | `wss://krikbuzz-api.onrender.com` |

## 2. Deployment Steps

1. **Push `main` to GitHub** (`git push origin main`).
2. **Deploy Backend on Render:**
   - Create a Blueprint pointing at `https://github.com/kishan-thamban/krikbuzz-live` using [`render.yaml`](./render.yaml).
   - Review the plan costs and approve provisioning.
   - Note the `krikbuzz-api` public URL (`https://<service>.onrender.com`).
   - `preDeployCommand` automatically runs `prisma migrate deploy` and idempotent `seed` (ensuring `demo` exists without resetting state).
3. **Deploy Frontend on Vercel:**
   - Import the GitHub repository, branch `main`.
   - **Root Directory:** `apps/web`
   - **Framework Preset:** Vite
   - **Install Command:** `pnpm install --frozen-lockfile` (from repo root — Vercel auto-detects pnpm workspace root)
   - **Build Command:** `pnpm --filter @krikbuzz/shared build && pnpm --filter web build`
   - **Output Directory:** `dist`
   - Add `VITE_API_BASE_URL` and `VITE_WS_BASE_URL` pointing to Render.
   - Verify **Settings → Deployment Protection → Standard Protection** so Production is publicly accessible with no Vercel login redirect.
4. **Update Render `CORS_ORIGIN`:**
   - Set `CORS_ORIGIN` on `krikbuzz-api` to your exact Vercel production URL (`https://...vercel.app`, no trailing slash).
5. **Optional AI Activation:**
   - Add `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` in Render secrets for both `krikbuzz-api` and `krikbuzz-worker`.
   - Set `MODERATION_PROVIDER=llm` on `krikbuzz-api` and `COMMENTARY_ENABLED=true` on `krikbuzz-worker`.
   - Until then, moderation fails closed (`503`) and Ask the Match returns `503`.

## 3. Post-Deploy Smoke Checklist

- Incognito load of Vercel URL (no Vercel login gate).
- Refresh `/matches/demo` directly (SPA rewrite returns `index.html`, loads match + balls + approved chat history).
- `GET https://<api>/api/health` returns `200 {"status":"ok"}`.
- `GET https://<api>/api/health/details` returns `200` with database & Redis connected.
- `GET https://<api>/api/matches/demo` shows advancing score/overs.
- Live WebSocket `/ws?matchId=demo&since=0` streams deliveries and reconnects cleanly.
- Signup, login, prediction submit/lock/settlement/leaderboard, chat (`201` if LLM configured, `422` blocked, `503` unconfigured), chat history persistence after refresh, and Ask the Match.
- Clean up smoke-test account/records after verification.
