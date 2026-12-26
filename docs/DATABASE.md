# Database Schema, Constraints & Reliability

Krikbuzz Live uses **PostgreSQL 17** with **Prisma 7** (`@prisma/adapter-pg` / `PrismaPg`). Schema source: `packages/db/prisma/schema.prisma`.

## 1. Enums

| Enum | Values |
|---|---|
| `MatchStatus` | `UPCOMING`, `LIVE`, `COMPLETED` |
| `UserRole` | `FAN`, `ADMIN` |
| `PredictionBucket` | `ZERO_TO_FIVE` (`"0-5"`), `SIX_TO_TEN` (`"6-10"`), `ELEVEN_PLUS` (`"11+"`) |
| `ModerationStatus` | `APPROVED`, `BLOCKED` |
| `DismissalType` | `BOWLED`, `CAUGHT`, `LBW`, `RUN_OUT`, `STUMPED`, `HIT_WICKET`, `OBSTRUCTING_THE_FIELD`, `HIT_BALL_TWICE`, `RETIRED_OUT` |
| `OutboxStatus` | `PENDING`, `PROCESSING`, `PUBLISHED`, `FAILED` |
| `PushDeliveryStatus` | `PROCESSING`, `SENT`, `FAILED` |

## 2. Models & Relationships

| Model | Purpose | Key Unique / Index Constraints |
|---|---|---|
| `User` | Accounts (`email`, Argon2id `passwordHash`, `role`, `tokenVersion`) | `@unique(email)` |
| `Match` | Match metadata, `oversLimit`, monotonic `nextSeq`, active `cycle` | `@unique(externalId)`, `@@index([status, startTime])` |
| `Ball` | Immutable delivery ledger (`seq`, `cycle`, `innings`, `over`, `ball`, runs, extras breakdown, wicket/dismissal fields, `commentary`, `commentaryAt`) | `@@unique([matchId, seq])`, `@@index([matchId, innings, seq])`, `@@index([matchId, cycle, innings, seq])`, `@@index([matchId, cycle, innings, over])` |
| `Prediction` | Fan over prediction (`bucket`, `points`, `settledAt`, `actualRuns`, `actualBucket`) | `@@unique([userId, matchId, cycle, innings, over])`, `@@index([matchId, innings, over])`, `@@index([matchId, cycle, innings, over])`, `@@index([matchId, userId])`, `@@index([userId, points])` |
| `ChatMessage` | Approved fan chat messages linked to `User` and `Match` | `@@index([matchId, createdAt])`, `@@index([matchId, moderation, createdAt])` |
| `OutboxEvent` | Transactional event log for reliable Redis Pub/Sub fan-out and lease recovery | `@@unique([matchId, eventType, seq])`, `@@index([status, availableAt, createdAt])`, `@@index([status, leaseExpiresAt])`, `@@index([matchId, seq, status])` |
| `PushSubscription` | User-owned Web Push endpoints per match (max 5/user/match) | `@@unique([matchId, endpoint])`, `@@index([matchId])`, `@@index([userId])` |
| `PushDelivery` | Per-subscription wicket push claim/lease/deduplication record | `@@unique([matchId, seq, subscriptionId])`, `@@index([matchId, seq])`, `@@index([status, leaseExpiresAt])` |
| `InningsSummary` | Permanent AI innings recap archive keyed per `(matchId, cycle, innings)` | `@@unique([matchId, cycle, innings])`, `@@index([matchId, generatedAt])`, `CHECK (cycle >= 1)`, `CHECK (innings IN (1, 2))` |

## 3. SQL CHECK Constraints

Enforced directly in PostgreSQL (`20261222150000_phase1_foundation/migration.sql`):

- **`Match`:** `oversLimit >= 1`, `nextSeq >= 1`, `cycle >= 1`.
- **`Ball`:**
  - `seq >= 1`, `cycle >= 1`, `innings IN (1, 2)`, `over >= 0`, `ball >= 1`.
  - All run/extra columns non-negative.
  - `extras = wideRuns + noBallRuns + byeRuns + legByeRuns + penaltyRuns`.
  - `totalRuns = runs + extras`.
  - Mutual exclusion: never both wide and no-ball; wide excludes bat/bye/leg-bye runs; never both bye and leg-bye; bat runs exclude bye/leg-bye.
  - `legalBall = (wideRuns = 0 AND noBallRuns = 0)`.
  - Wicket consistency: `wicket = false` requires `dismissalType IS NULL AND dismissedBatter IS NULL`; `wicket = true` requires both non-null and non-blank `dismissedBatter`.
- **`Prediction`:** `cycle >= 1`, `innings IN (1, 2)`, `over >= 0`, `points >= 0`, `actualRuns IS NULL OR actualRuns >= 0`.
- **`OutboxEvent`:** `attempts >= 0`, `seq IS NULL OR seq >= 1`, `status <> 'PROCESSING' OR (leaseOwner IS NOT NULL AND leaseExpiresAt IS NOT NULL)`.
- **`InningsSummary` (`20261226160000_add_innings_summary/migration.sql`):** `cycle >= 1`, `innings IN (1, 2)`, `UNIQUE (matchId, cycle, innings)`, `FOREIGN KEY (matchId) REFERENCES Match(id) ON DELETE CASCADE`.

## 4. Row-Lock Sequencing & Prediction Settlement

- **Ball append (`appendNextBall`):** Acquires `SELECT ... FROM "Match" WHERE "id" = $1 FOR UPDATE` (`packages/db/src/matchLock.ts`), allocates `seq = nextSeq`, increments `nextSeq` (and `cycle` when auto-looping), inserts `Ball`, inserts `BALL_COMMITTED` `OutboxEvent` (and optional `WICKET_PUSH` event only when `WEB_PUSH_ENABLED=true`), and settles any newly completed over atomically in one transaction.
- **Prediction submission (`submitPrediction`):** Acquires the **same** `Match` row lock so predictions immediately reject with `409 PREDICTION_LOCKED` the moment the first delivery (legal or illegal) of that over commits. Database unique index `@@unique([userId, matchId, cycle, innings, over])` prevents concurrent duplicates.
- **Settlement (`settleOverPredictionsInTx`):** Sums `Ball.totalRuns` (all legal + illegal deliveries) across the over, scores `10` exact / `3` adjacent / `0` otherwise, updates conditionally with `AND "settledAt" IS NULL`, and emits a non-ball `PREDICTIONS_SETTLED` outbox event. `reconcileUnsettledOvers` sweeps any missed completed overs every `RECONCILE_INTERVAL_MS` (`120000ms`).

## 5. Transactional Outbox & Lease Recovery

- Events start `PENDING` (`attempts = 0`).
- `OutboxRelay` claims batches with `leaseOwner` and `leaseExpiresAt` (`OUTBOX_LEASE_SECONDS = 30`).
- `BALL_COMMITTED` events carry monotonic `seq` and enforce strict head-of-line ordering per match; non-ball events (`COMMENTARY_UPDATED`, `CHAT_APPROVED`, `PREDICTIONS_SETTLED`) carry `seq = NULL` so they never block ball delivery.
- Transient failures retry up to **`OUTBOX_MAX_ATTEMPTS = 10`** with exponential backoff (`OUTBOX_BACKOFF_BASE_MS = 2000`, capped at `300s`, ~13.5 min cumulative).
- Permanent payload/serialization failures fail fast to `FAILED` without burning the retry budget.
- Expired `PROCESSING` leases recover automatically and stale workers are fenced from overwriting state.
- `PUBLISHED` events auto-prune after `OUTBOX_RETENTION_DAYS = 7`.
- Admins can inspect and safely requeue `FAILED` rows via `/api/admin/outbox/failed*` and `POST /api/admin/outbox/:id/retry`.

## 6. Atomic Commentary Persistence

Both `saveBallCommentary()` and `saveBallCommentaries()` (`packages/db/src/commentary.ts`) use a **single data-modifying PostgreSQL CTE** (`UPDATE "Ball" ... WHERE "commentary" IS NULL` + `INSERT INTO "OutboxEvent"` with monotonic `createdAt` spacing and UTC ISO-8601 `commentaryAt`). This avoids 4-round-trip `BEGIN`/`UPDATE`/`INSERT`/`COMMIT` latency on Neon Free (reducing average persistence time in live production from `~880–951 ms` to **`~320–406 ms`**).

## 7. Migration History

1. `20261222040254_init` — Initial schema (`User`, `Match`, `Ball`, `Prediction`, `ChatMessage`).
2. `20261222150000_phase1_foundation` — Cycles, `nextSeq`, full extras/dismissals, `OutboxEvent`, indexes, and SQL `CHECK` constraints.
3. `20261224153000_add_user_token_version` — `User.tokenVersion` for server-side JWT revocation.
4. `20261225113000_add_web_push` — `PushSubscription` and `PushDelivery` tables.
5. `20261225114500_push_delivery_lease` — `leaseOwner` / `leaseExpiresAt` columns for crash-recoverable push delivery leases.
6. `20261226160000_add_innings_summary` — `InningsSummary` permanent archive table with `UNIQUE (matchId, cycle, innings)`, `CHECK` constraints, and `generatedAt` index.

## 8. Historical Ball Retention

- Controlled by `pruneOldCycleBalls` (`packages/db/src/balls.ts` / worker sweep every 60 minutes).
- **Disabled by default (`BALL_RETENTION_ENABLED=false`).**
- When explicitly opted in, deletes only `Ball` rows older than `BALL_RETENTION_DAYS` (`7`) in cycles strictly older than `BALL_RETENTION_KEEP_COMPLETED_CYCLES` (`1`) in bounded batches (`BALL_RETENTION_BATCH_SIZE = 500`), protecting active cycles, recent completed cycles, and unsettled predictions.
- **Archive preservation:** `InningsSummary` references `Match` (not `Ball`), so previously persisted AI innings recaps remain permanently readable via `GET /api/matches/:id/innings-history` and `/innings-summary` even if older `Ball` rows are pruned.
