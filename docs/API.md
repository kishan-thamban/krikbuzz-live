# API & WebSocket Contract Reference

All endpoints are served from `https://krikbuzz-api-w4bw.onrender.com` (production) or `http://localhost:4000` (local). Verified directly against route registrations in `apps/api/src/routes/*`, `apps/api/src/app.ts`, and Zod schemas in `packages/shared/src/contracts.ts`.

## Contract Alignment Summary

Every endpoint path, HTTP method, query parameter, JSON field name, role string, and WebSocket event type required by the original specification is preserved verbatim:
- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` (`{ email, password, name }`) & `POST /api/auth/login` (`{ email, password }`) → `{ token, user }`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → `{ balls, ... }`
- `WS /ws?matchId=<id>&since=<seq>` (`type: "ball"`, strictly increasing `seq`)
- `POST /api/matches/:id/predictions` (`{ innings, over, bucket }`, buckets: `"0-5"`, `"6-10"`, `"11+"`)
- `GET /api/matches/:id/leaderboard`
- `POST /api/matches/:id/chat` (`{ text }`)
- `POST /api/matches/:id/ask` (`{ question }` → `{ answer }`) — exact `/ask` route (no `/ask-match` alias exists)
- `POST /api/matches/:id/simulate` (admin-only)

**Minor additive fields (backward-compatible):**
- `GET /api/matches/:id/balls` adds `hasMore` and `nextSince` for bounded cursor pagination (`limit` default `300`, max `500`, optional `cycle`).
- Additional utility endpoints exist: `GET /api/health/details`, `GET /api/capabilities`, `GET /api/auth/me`, `POST /api/auth/logout`, `GET /api/matches/:id`, `GET /api/matches/:id/predictions/me`, `GET /api/matches/:id/chat`, `GET /api/matches/:id/innings-history`, `GET /api/matches/:id/innings-summary`, `/api/push/config`, `/api/matches/:id/push-subscriptions*`, and `/api/admin/outbox/*`.

---

## REST Endpoints

### Health & Capabilities

| Method & Path | Auth | Query / Body | Response (`200`) | Notes |
|---|---|---|---|---|
| `GET /api/health` | Public | — | `{ "status": "ok" }` | Liveness only; touches neither DB nor Redis; does not wake simulator |
| `GET /api/health/details` | Public | — | `{ status, database, redis, failedOutboxCount, worker? }` | Returns `503` if DB, Redis, outbox check, or worker is unhealthy; `worker.commentary` is explicit `null` if enabled and unavailable |
| `GET /api/capabilities` | Public | — | `{ chatModeration, askMatch, commentary, wicketPush }` | Secret-free runtime flags; verified live prod snapshot (`2026-12-26T10:36Z`) reports all four `true` (repo/Blueprint defaults keep moderation, commentary, and push `false`) |

### Authentication

Bearer token header: `Authorization: Bearer <token>`. Verified against authoritative PostgreSQL `User.tokenVersion` on every protected request.

| Method & Path | Auth | Request Body | Response | Status Codes & Rate Limits |
|---|---|---|---|---|
| `POST /api/auth/signup` | Public | `{ email, password (min 8, max 128), name (1–100) }` | `{ token, user: { id, email, name, role: "fan", createdAt } }` | `201`, `400` validation, `409` duplicate email, `429` IP RL (`10/900s`), `503` Redis down. Client-supplied `role` is stripped; always assigns `"fan"` |
| `POST /api/auth/login` | Public | `{ email, password }` | `{ token, user }` | `200`, `401` invalid credentials (timing-equalized dummy Argon2id), `429` IP RL (`20/900s`) or fail RL (`10/900s`), `503` Redis down |
| `GET /api/auth/me` | Bearer | — | `{ user }` | `200`, `401` missing/expired/revoked JWT |
| `POST /api/auth/logout` | Bearer | — | `{ "ok": true }` | `200`, `401`. Conditionally increments `tokenVersion`, revoking all active sessions for that user |

### Matches & Simulation

| Method & Path | Auth | Query / Body | Response | Status Codes |
|---|---|---|---|---|
| `GET /api/matches` | Public | — | `{ matches: MatchScoreboardView[] }` | `200`. Batched in ≤ 2 DB queries; passive read (does not wake simulator) |
| `GET /api/matches/:id` | Public | — | `{ match: MatchScoreboardView }` | `200`, `404`. Wakes/keeps simulator active |
| `GET /api/matches/:id/balls` | Public | `?since=<int>=0&limit=<1..500>&cycle=<int>=1` | `{ balls: BallEvent[], hasMore: boolean, nextSince: number }` | `200`, `400` invalid query, `404` unknown match. Strictly `seq > since`, ascending `seq`; passive read |
| `POST /api/matches/:id/simulate` | Bearer `admin` | Optional `{ runs?, wideRuns?, noBallRuns?, byeRuns?, legByeRuns?, penaltyRuns?, wicket?, dismissalType?, dismissedBatter?, autoLoop? }` | `{ ball: BallEvent, scoreboard }` | `201`, `400` invalid delivery, `401`, `403` non-admin, `404`, `409` match completed, `429` per-admin RL (`60/60s`), `503` Redis unavailable |

### Predictions & Leaderboard

| Method & Path | Auth | Query / Body | Response | Status Codes |
|---|---|---|---|---|
| `POST /api/matches/:id/predictions` | Bearer `fan` | `{ innings: 1 \| 2, over: int >= 0, bucket: "0-5" \| "6-10" \| "11+" }` | `{ prediction }` | `201`, `400` out-of-range/invalid bucket, `401`, `403` non-fan, `404`, `409` locked / not eligible / duplicate |
| `GET /api/matches/:id/predictions/me` | Bearer | `?cycle=<int>=1` (defaults to active cycle) | `{ matchId, cycle, predictions }` | `200`, `400`, `401`, `404`. Strictly scoped to authenticated `userId` |
| `GET /api/matches/:id/leaderboard` | Public | `?cycle=<int>=1` (cumulative when omitted) | `{ matchId, cycle, leaderboard: [{ rank, userId, name, points, predictionsCount, exactHits }] }` | `200`, `400`, `404`. Ranked by `points DESC`, `exactHits DESC`, `name ASC`, `userId ASC`; ties share competition rank (`1, 1, 3`) |

### Fan Chat

| Method & Path | Auth | Query / Body | Response | Status Codes & Rate Limits |
|---|---|---|---|---|
| `GET /api/matches/:id/chat` | Public | `?limit=<1..100>` (default `50`) | `{ messages: ChatMessageView[] }` | `200`, `400`, `404`. Approved messages only |
| `POST /api/matches/:id/chat` | Bearer `fan` | `{ text (trimmed, 1–500) }` | `{ message: ChatMessageView }` | `201`, `400`, `401`, `403`, `404`, `422` `MODERATION_BLOCKED` (never persisted/broadcast), `429` **5 messages / 10 seconds / user** (`Retry-After`), `503` unconfigured / quota / Redis / provider outage (fail closed, propagates bounded upstream `429 Retry-After`) |

### Ask the Match & AI Innings Summary

| Method & Path | Auth | Request Body / Query | Response | Status Codes & Rate Limits |
|---|---|---|---|---|
| `POST /api/matches/:id/ask` | Public | `{ question (trimmed, 1–500) }` | `{ answer: string }` | `200`, `400`, `404`, `429` per-IP (`10/60s`), shared RPM (`12/60s`), shared daily (`450`), or Ask daily (`200`), `503` unconfigured / Redis down / provider error (propagates bounded upstream `429 Retry-After`) |
| `GET /api/matches/:id/innings-history` | Public | `?limit=<1..100>` (default `40`) | `{ matchId, activeCycle, entries: [{ matchId, cycle, innings, battingTeam, bowlingTeam, deliveries, runs, wickets, legalBalls, overs, completed, status: "completed_with_summary" \| "completed_no_summary" \| "in_progress", hasSummary, summarySource, generatedAt }] }` | `200`, `400`, `404`, `429` per-IP RL (`60/60s`), `503` Redis unavailable. Ordered newest first (`cycle DESC, innings DESC`); includes saved archive entries even if old balls were pruned |
| `GET /api/matches/:id/innings-summary` | Public | `?innings=<1\|2>&cycle=<int>=1` (`cycle` defaults to active cycle) | `{ matchId, cycle, innings, status: "ready" \| "in_progress" \| "insufficient_data" \| "fallback", source: "ai" \| "deterministic", cached, persisted, generatedAt, reason?, summary: { headline, overview, batting, bowling, turningPoints } \| null, highlights, scorecard? }` | `200`, `400`, `404`, `429` per-IP RL (`60/60s`), `503` Redis unavailable. Lookup order: PostgreSQL `InningsSummary` → Redis 24h cache (promoted to DB) → on-demand Gemini 3.1 Flash Lite (singleflight + shared `LLM_RPM_LIMIT=12`/`LLM_DAILY_LIMIT=450`) → deterministic fallback. Never overwrites saved AI summaries |

### Web Push Subscriptions (Optional Bonus B1)

| Method & Path | Auth | Request Body | Response | Status Codes & Rate Limits |
|---|---|---|---|---|
| `GET /api/push/config` | Public | — | `{ enabled: boolean, publicKey: string \| null }` | `200` (secret-free) |
| `GET /api/matches/:id/push-subscriptions/me` | Bearer | — | `{ subscribed: boolean, endpoints: string[] }` | `200`, `401`, `404` |
| `POST /api/matches/:id/push-subscriptions` | Bearer | `{ endpoint (HTTPS URL), keys: { p256dh, auth } }` | `{ subscription: { id, matchId, endpoint }, duplicate }` | `201` created / `200` duplicate, `400`, `401`, `404`, `429` per-user RL (`10/60s`) or max 5 subs/user/match, `503` push disabled or Redis down |
| `DELETE /api/matches/:id/push-subscriptions` | Bearer | `{ endpoint }` | `{ removed }` | `200`, `400`, `401`, `429` per-user RL (`10/60s`), `503` Redis down. Ownership enforced |

### Admin Outbox Diagnostics & Recovery

| Method & Path | Auth | Query / Body | Response | Status Codes |
|---|---|---|---|---|
| `GET /api/admin/outbox/failed` | Bearer `admin` | `?matchId=<str>&limit=<1..500>` | `{ events }` | `200`, `400`, `401`, `403` |
| `GET /api/admin/outbox/failed/:id` | Bearer `admin` | — | `{ event }` | `200`, `400`, `401`, `403`, `404` |
| `POST /api/admin/outbox/:id/retry` | Bearer `admin` | — | Requeue outcome object | `200`, `400`, `401`, `403`, `404`, `409` active lease or invalid state |

---

## WebSocket Contract

- **Endpoint:** `/ws?matchId=<id>&since=<seq>` (production: `wss://krikbuzz-api-w4bw.onrender.com/ws?matchId=demo&since=0`)
- **Upgrade rejections:** `400` invalid params, `404` unknown path or match, `503` DB/service unavailable.
- **Heartbeat & Backpressure:** `30s` ping/pong heartbeat; evicts clients exceeding `maxBufferedAmountBytes` (`1 MiB`) or `maxBufferSize` (`500` queued replay events) with close code `1013`.
- **Ordering:** Missed balls (`seq > since`) are replayed from PostgreSQL in strict ascending `seq` order **before** transitioning to `LIVE` delivery, with `(matchId, seq)` deduplication and zero gaps.

### Server-to-Client Event Types

| `type` | Required / Key Fields | Ordering & Deduplication |
|---|---|---|
| `"ball"` | `type`, `eventId?`, `id`, `matchId`, `seq` (int `>= 1`), `cycle`, `innings` (`1 \| 2`), `over`, `ball`, `battingTeam`, `bowlingTeam`, `batter`, `bowler`, `runs`, `wideRuns`, `noBallRuns`, `byeRuns`, `legByeRuns`, `penaltyRuns`, `extras`, `totalRuns`, `wicket`, `dismissalType?`, `dismissedBatter?`, `legalBall`, `commentary?`, `commentaryAt?`, `timestamp` | Strictly increasing `seq`; replay-before-live via `OrderedClientStream` |
| `"commentary"` | `type`, `eventId?`, `matchId`, `seq`, `commentary`, `commentaryAt` | Non-ball aux event (FIFO dedupe cache, `500` keys); never alters ball `lastSentSeq` |
| `"chat"` | `type`, `eventId?`, `id`, `matchId`, `userId`, `userName`, `text`, `createdAt` | Non-ball aux event (FIFO dedupe cache); approved messages only |
| `"leaderboard"` | `type`, `eventId?`, `matchId`, `cycle?`, `innings?`, `over?`, `settledCount?` | Non-ball aux event signaling frontend to refetch `/leaderboard` and `/predictions/me` |
| `"error"` | `type: "error"`, `code`, `message` | Sent before closing on `MATCH_NOT_FOUND`, `REPLAY_FAILED`, `SEQUENCE_GAP`, or `SLOW_CLIENT` |

---

## Error Format & Fail-Closed Semantics

- Structured errors follow `{ "error": "<safe message>", "code"?: "<CODE>", "details"?: ... }` (rate-limit `429` responses include `Retry-After` header and `{ "error": "..." }`).
- Redis outages during any rate-limit or LLM quota check return **`503`** with **`Retry-After: 10`** without leaking internal error strings or credentials.
- Upstream LLM HTTP `429` errors on chat moderation and Ask Match propagate bounded `Retry-After` (`1`–`3600` seconds) while failing closed with HTTP `503`.
