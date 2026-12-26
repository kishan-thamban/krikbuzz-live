# Architecture & System Design

Krikbuzz Live is structured as a single `pnpm` workspace monorepo deployed across four free-tier services (`$0/month` total).

## 1. Monorepo Package Responsibilities

| Package | Path | Responsibility |
|---|---|---|
| `@krikbuzz/shared` | `packages/shared` | Pure TypeScript domain rules (`cricket.ts`, `predictions.ts`, `simulator.ts`), Zod API/WS contracts (`contracts.ts`), Redis channel/key helpers (`realtime.ts`), and reusable OpenAI-compatible `LlmClient` (`llm.ts`). |
| `@krikbuzz/db` | `packages/db` | Prisma 7 schema & migrations, `PrismaPg` client, `Match` row-lock primitive (`matchLock.ts`), delivery append/pagination (`balls.ts`), prediction locking/settlement/leaderboard (`predictions.ts`), chat helpers (`chat.ts`), commentary context/atomic CTE persistence/backlog query (`commentary.ts`), Ask Match & innings summary context builder (`matchContext.ts`), persistent `InningsSummary` archive helpers (`inningsSummary.ts`), outbox leasing/recovery (`outbox.ts`), and Web Push storage/leasing (`push.ts`). |
| `@krikbuzz/api` | `apps/api` | Express 5 REST API, Argon2id + JWT `tokenVersion` authentication, atomic Redis Lua rate limits & shared LLM quotas, `AskMatchService`, `InningsSummaryService`, `ModerationProvider`, native `ws` hub (`MatchWebSocketHub`), and optional embedded worker boot (`EMBED_WORKER=true`). |
| `@krikbuzz/worker` | `apps/worker` | `DemoMatchSimulator` (Redis leader lock, start-to-start 3s loop), `OutboxRelay` (lease-fenced Redis Pub/Sub publisher), `CommentaryWorker` + `GeminiLiveSessionPool` (3-session continuous streaming pool with `persistTimeoutMs` guard), `WicketPushWorker` (optional VAPID sender), prediction reconciliation sweep, and opt-in `Ball` retention sweep. |
| `web` | `apps/web` | React 19 + Vite 8 + Tailwind CSS mobile-first SPA, `useMatchStream` reconnect/fallback controller, `MatchSocketClient`, `matchState` stream reducer with `pendingCommentaryBySeq`, `InningsSummaryCard`, `InningsHistoryPanel`, `ErrorBoundary`, `localStorage` scorecard cache, Service Worker (`public/sw.js`), Web Push toggle, and Voice Ask Match controls. |

## 2. System & Data-Flow Diagram

```mermaid
flowchart TB
    subgraph Client["Vercel Hobby ($0/mo)"]
        PWA["React 19 PWA + Service Worker\n(localStorage Scorecard Cache)"]
    end

    subgraph Compute["Render Free Web Service ($0/mo, EMBED_WORKER=true)"]
        API["Express 5 REST API\n(Auth, Matches, Predictions, Chat, Ask, Push, Admin)"]
        WS["MatchWebSocketHub\n(/ws?matchId=<id>&since=<seq>)"]
        Sim["DemoMatchSimulator\n(3s start-to-start, leader lock)"]
        Relay["OutboxRelay\n(nudge + 10s poll, lease fencing)"]
        Comm["CommentaryWorker\n(continuous pump, atomic CTE flush)"]
        Pool["GeminiLiveSessionPool\n(3 WS sessions, early resolve)"]
        Push["WicketPushWorker\n(VAPID, live-enabled)"]
    end

    subgraph Data["Managed Free Data Tier ($0/mo)"]
        PG[("Neon Free PostgreSQL 17\n(Row Locks, CHECKs, Outbox, InningsSummary)")]
        Redis[("Upstash Redis Free (TLS)\n(Pub/Sub, Locks, Lua Quotas)")]
    end

    subgraph AI["Google AI Studio Free Tier ($0/mo)"]
        GLive["Gemini Live API\nmodels/gemini-2.5-flash-native-audio-latest"]
        GText["Gemini 3.1 Flash Lite\n(OpenAI-compat /chat/completions)"]
    end

    PushSvc["Browser Push Services\n(Standard VAPID Web Push)"]

    PWA <-->|"HTTPS REST"| API
    PWA <-->|"WSS /ws"| WS
    API <--> PG
    API <--> Redis
    API <-->|"Ask Match, Moderation & Innings Summary"| GText
    Sim -->|"FOR UPDATE tx: Ball + OutboxEvent"| PG
    Sim <-->|"sim:lock:<matchId>"| Redis
    Sim -->|"nudge()"| Relay
    Sim -->|"recordSimulatorBall(ball)"| Comm
    Relay <-->|"claim + publish"| PG
    Relay -->|"PUBLISH match:<id>:events"| Redis
    Redis -->|"SUBSCRIBE"| WS
    Comm -->|"atomic CTE save + OutboxEvent"| PG
    Comm <--> Pool
    Pool <-->|"BidiGenerateContent WSS"| GLive
    Comm -->|"nudge()"| Relay
    Push <-->|"claim WICKET_PUSH + PushDelivery leases"| PG
    Push -->|"sendNotification (TTL 300s)"| PushSvc
    PushSvc -->|"push event (SW notificationclick)"| PWA
```

## 3. Core Reliability Mechanisms

### PostgreSQL Row Locking & Transactional Outbox
- Every ball insertion (`appendNextBall`), prediction submission (`submitPrediction`), and over settlement (`settleOverPredictionsInTx`) acquires `SELECT ... FROM "Match" WHERE "id" = $1 FOR UPDATE` inside a single database transaction.
- This guarantees unique contiguous `Ball.seq`, atomic `Ball` + `OutboxEvent` persistence, zero lost predictions at over start, and exactly-once settlement (`AND "settledAt" IS NULL`).
- Non-ball events (`COMMENTARY_UPDATED`, `CHAT_APPROVED`, `PREDICTIONS_SETTLED`) store `OutboxEvent.seq = NULL` so they never head-of-line block `BALL_COMMITTED` delivery. Optional `WICKET_PUSH` events are enqueued only when `WEB_PUSH_ENABLED=true`.

### Redis Keyspace & Multi-Instance Fan-Out
| Key / Channel Pattern | Purpose |
|---|---|
| `match:<matchId>:events` | Pub/Sub channel carrying `ball`, `commentary`, `chat`, and `leaderboard` JSON events |
| `sim:lock:<matchId>` | Leader lease lock (`TTL=30s`, renewed every `~15s` via Lua compare-and-renew) |
| `rl:auth:signup:ip:<ip>`, `rl:auth:login:ip:<ip>`, `rl:auth:login:fail:<ip>:<email>` | Auth sliding/fixed-window Lua rate limits |
| `rl:chat:user:<userId>` | Exact `5 messages / 10 seconds` Lua chat rate limit |
| `rl:ask:ip:<ip>` | Per-IP Ask the Match rate limit (`10 / 60s`) |
| `rl:llm:rpm`, `rl:llm:daily:<YYYY-MM-DD>`, `rl:ask:daily:<YYYY-MM-DD>` | Shared atomic API-side LLM RPM/RPD budgets |
| `rl:push:user:<userId>` | Push subscription mutation limit (`10 / 60s`) |
| `rl:simulate:user:<userId>` | Admin simulation endpoint rate limit (`60 / 60s`) |
| `rl:summary:ip:<ip>` | Per-IP innings summary/history read limit (`60 / 60s`) |
| `summary:innings:<matchId>:<cycle>:<innings>` | Cached AI innings summary JSON (`TTL=24h`, backed permanently by PostgreSQL `InningsSummary`) |
| `summary:innings:lock:<matchId>:<cycle>:<innings>` | Cross-instance singleflight generation lock (`TTL=20s`) |
| `summary:innings:fail:<matchId>:<cycle>:<innings>` | Transient failure cooldown (`TTL=30s`) |

Production runs **1 Render Free instance** (`$0/month`), while `MatchWebSocketHub` and `OutboxRelay` propagate events exclusively through Redis Pub/Sub — cross-instance scaling is verified locally in `apps/api/src/test/wsMultiInstance.test.ts`.

### Embedded Worker Lifecycle & Idle Pause
- `startWorkerRuntime()` runs inside the API process when `EMBED_WORKER=true`.
- After **5 minutes (`SIMULATOR_IDLE_PAUSE_MS=300000`)** with no connected WebSocket clients and no non-passive match traffic, the simulator pauses, releases `sim:lock:demo`, pauses commentary/push workers, and halts background SQL polling so Neon scales to zero.
- `GET /api/health`, `/api/health/details`, `/api/capabilities`, `/api/matches`, and `/api/matches/:id/balls` are passive and do **not** wake or keep the simulator alive. Opening `/matches/demo` or connecting `/ws` resumes immediately without gaps or burst catch-ups.
- Render Free independently sleeps the container after 15 minutes of zero inbound HTTP traffic (~30–60s cold wake-up).

### Delivery Ordering, Reconnect Replay & Retries
- `MatchWebSocketHub` subscribes to Redis **before** running the PostgreSQL catch-up query (`listBallsSince`), buffering incoming live events in `OrderedClientStream`, draining contiguously in ascending `seq` order, and deduplicating by `(matchId, seq)`.
- If Redis reconnects while a client's DB replay is already in flight, `needsReconnectRecovery` coalesces a follow-up catch-up replay after the active replay finishes.
- `OutboxRelay` claims events with lease fencing (`leaseOwner` + `leaseExpiresAt`), retries transient errors up to 10 times (`2s` base exponential backoff capped at `300s`), and fails fast to `FAILED` on permanent serialization errors. Admin endpoints allow inspection and safe requeue.

## 4. Data Model Summary

```text
User 1──* Prediction *──1 Match 1──* Ball
User 1──* ChatMessage *──1 Match
User 1──* PushSubscription *──1 Match
PushSubscription 1──* PushDelivery
Match 1──* InningsSummary
Match 1──* OutboxEvent
```

| Model | Key Relationships | Purpose |
|---|---|---|
| `User` | Has many `Prediction`, `ChatMessage`, `PushSubscription` | Authenticated accounts with Argon2id `passwordHash`, `role` (`FAN`/`ADMIN`), and `tokenVersion` for JWT revocation |
| `Match` | Has many `Ball`, `Prediction`, `ChatMessage`, `OutboxEvent`, `PushSubscription`, `InningsSummary` | Match metadata, `oversLimit`, monotonic `nextSeq`, and active looping `cycle` (row-locked on writes) |
| `Ball` | Belongs to `Match` | Immutable delivery ledger keyed by `(matchId, seq)` storing runs, full extras breakdown, wicket/dismissal fields, and optional `commentary` |
| `Prediction` | Belongs to `User`, `Match` | One over-run bucket prediction per `(userId, matchId, cycle, innings, over)` with deterministic settlement fields |
| `ChatMessage` | Belongs to `User`, `Match` | Persisted fan chat messages with moderation status (`APPROVED`/`BLOCKED`) and optional reason |
| `OutboxEvent` | Belongs to `Match` | Transactional event log backing lease-fenced Redis Pub/Sub delivery, retries, and admin requeue |
| `PushSubscription` | Belongs to `User`, `Match`; has many `PushDelivery` | User-owned Web Push endpoints per match (capped at 5 per user per match) |
| `PushDelivery` | Belongs to `PushSubscription` | Per-subscription wicket delivery lease/dedupe record keyed by `(matchId, seq, subscriptionId)` |
| `InningsSummary` | Belongs to `Match` | Permanent archive of AI-generated innings recaps keyed by `(matchId, cycle, innings)`; survives Redis expiry and optional `Ball` retention pruning |

See [docs/DATABASE.md](./DATABASE.md) for every index, unique constraint, SQL `CHECK` constraint, and migration.

## 5. Key Engineering Trade-offs

| Decision | Benefit | Trade-off |
|---|---|---|
| PostgreSQL as persistent source of truth | Survives restarts, Redis flushes, and outages; atomic `FOR UPDATE` row locking prevents seq gaps and double predictions | Higher write latency than in-memory state (mitigated by atomic CTEs and batched reads) |
| Redis for realtime coordination, caching & pub/sub | Low-latency fan-out, atomic Lua rate limits/quotas, leader locks, and 24h innings summary cache | Upstash Free caps at 500k commands/month; Redis outages fail closed (`503`) on rate limits/quotas |
| WebSocket replay using monotonic `seq` numbers | Zero-gap catch-up after disconnects via subscribe-first PostgreSQL replay and deduplication | Clients must track `lastSentSeq`; replay buffer is bounded (`500` events, `1 MiB` backpressure) |
| Background worker package (`apps/worker`) with `EMBED_WORKER=true` mode | Keeps scoring/outbox/AI cleanly decoupled in code while running in one `$0/month` Render Free container | Embedded mode shares 512 MB RAM and 15-min idle sleep across API, WS, and worker |
| Single-instance production vs multi-instance design | Zero paid scaling infrastructure; Redis Pub/Sub code already supports 2+ instances (tested locally) | Production runs 1 instance only — no horizontal redundancy or live multi-instance failover |
| `SIMULATOR_IDLE_PAUSE_MS=300000` | Lets Neon scale to zero; keeps Upstash well under 500k commands/mo | Pauses `demo` after 5 min with no viewers (partial vs literal always-live spec); UptimeRobot `/api/health` keeps Render warm but does not prevent idle pause |
| Asynchronous Gemini Live commentary (3 sessions, audio discarded) | Genuine every-ball AI text commentary at `~3.1s` end-to-end without blocking ball commits | Higher complexity (rotation, draining state, grounding validation, `persistTimeoutMs` guard) |
| Shared Redis Lua LLM quota (`12 RPM`, `450 RPD`, `200 Ask RPD`) | Protects Gemini 3.1 Flash Lite free tier from exhaustion & surprise bills | Rejects excess traffic with `429`/`503` instead of falling back to paid APIs |
| Fail-closed chat moderation | Guarantees unmoderated/abusive text is never persisted or broadcast | Chat sending returns `503` when `MODERATION_PROVIDER=unconfigured` (default); live prod reports `chatModeration: true` |
| Persistent `InningsSummary` archive + 24h Redis cache (G2) | Permanent historical recaps even after Redis expiry or cycle rollover; singleflight + on-demand generation avoids wasting 500 RPD quota on unwatched looping innings | First view of an uncached completed innings makes one Gemini call; falls back to deterministic 3-highlight strip on outage/quota |
