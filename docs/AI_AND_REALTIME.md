# AI Integrations & Realtime Engineering

## 1. Every-Ball AI Commentary (Gemini Live API)

- **Status:** **Implemented, tested locally, and verified live in production** (`commentary: true`).
- **Model & Protocol:** Google Gemini Live API (`models/gemini-2.5-flash-native-audio-latest`) over `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` with `thinkingConfig: { thinkingBudget: 0 }`, `responseModalities: ["AUDIO"]`, `outputAudioTranscription: {}`, `contextWindowCompression: { slidingWindow: {} }`, and `sessionResumption`.
- **Audio handling:** Native PCM audio chunks are **immediately discarded** without buffering, decoding, storing, or playing back; only `outputAudioTranscription` text is retained and persisted. Binary frames use `ws.binaryType = "arraybuffer"` so JSON frames decode synchronously in strict order.

### Three-Session Pool & Continuous Pipeline
- `GeminiLiveSessionPool` (`apps/worker/src/geminiLiveCommentary.ts`) maintains **3 independent persistent WebSocket sessions** (`COMMENTARY_LIVE_POOL_SIZE = 3`), rotating each session every **10 completed deliveries** with fresh authoritative match state.
- Handles `GoAway` rotation, `1011`/`429` global cooldowns with `Retry-After`, connection backoff with jitter, and clean `pauseForIdle()` / `resume()`.
- `CommentaryWorker` (`apps/worker/src/commentary.ts`) runs a **continuous non-blocking pipeline** in Live mode (`pumpLivePool` + `scheduleFlush`): as soon as **any** single session finishes, it buffers the result, triggers a non-blocking batched DB flush, and immediately dispatches the next oldest pending ball onto the freed slot (zero `Promise.allSettled` batch barrier).
- **Early resolve on `generationComplete`:** Per Gemini Live protocol, final `outputTranscription` chunks arrive before `generationComplete`. Validated transcripts resolve immediately on `generationComplete` while holding the slot in `draining` state until `turnComplete` arrives (preventing interleaved turns). Invalid/empty transcripts wait for `turnComplete`. Live production verified **`lateTranscriptionChunks: 0`**.
- **Zero-query fast path:** `extendCommentaryMatchContext()` advances the cached context in memory for contiguous sequential deliveries (`seq === lastSeq + 1`), allowing `tryFastDispatchBall()` to dispatch straight to Gemini Live without redundant pre-dispatch DB scans.

### Strict Grounding Validation & Retry Behavior
`validateLiveCommentaryTranscript()` enforces:
- Non-empty, `<= 240` chars, plain broadcast text (no JSON/markdown/metadata prefixes).
- Single sentence after deterministic `dedupeExactTrailingPhrase()` (handles exact repeated trailing clauses and zero-space full-sentence repeats) and `normalizeBroadcastLeadIn()` (`"FOUR! ..."` → `"Four — ..."`).
- Rejects ungrounded batter totals (when `batterTotalRuns` is absent), incorrect team scores (against `scoreAfterDelivery`), unsupported wicket claims on non-wicket balls (after `maskNonDismissalWicketPhrases()` excludes safe terms like `mid-wicket`, `wicket-keeper`, `over the wicket`, `without losing a wicket`), and invented dismissal types when `dismissalType` is `null`.
- Failed balls enter exponential backoff while head-of-line stall guards (`maxOrderWaitFailures = 2`, `orderStallTimeoutMs = 15_000ms`) ensure one rejected ball cannot permanently freeze newer live deliveries.

### Atomic Persistence & Live Production Telemetry (`7ed4df5` / `4360e53`)
- Persisted via single-round-trip atomic PostgreSQL CTE (`saveBallCommentary` / `saveBallCommentaries`) emitting `COMMENTARY_UPDATED` (`OutboxEvent.seq = NULL`, `payload.seq = <ball seq>`).
- **Measured live production verification (2026-12-26T08:46Z, post-deploy):** `lastBallSeq: 9996`, `lastTickStartIntervalMs: 3000`, `lastCommittedIntervalMs: 3231`, `failedOutboxCount: 0`, `commentaryPerMin: 20` vs `simulatorPerMin: 20`, `backlogLagSeqs: 1`, `backlogTrend: "stable"`, `avgQueueWaitMs: 142 ms`, `avgGenerationMs: 2829 ms`, `avgPersistMs: 492 ms`, `avgEndToEndMs: 4962 ms`, `totalSaved: 82`, `totalRetries: 2`, `totalRateLimitHits: 0`, `lateTranscriptionChunks: 0`. Live WS probe replayed/streamed `seq=9993..10000` with `0` duplicates, `0` out-of-order frames, and live `commentary` events for `9997, 9998, 9999`.
- **Persistence deadlock hardening (`d92ebea`):** A live probe at `2026-12-26T10:36Z` caught `CommentaryWorker` stalled with `totalGenerated: 41, totalSaved: 0, bufferedCount: 22, avgPersistMs: null, lastError: null`. `flushOrderedBuffer()` now enforces `persistTimeoutMs = 15_000ms` around `saveBallCommentaries()` (releasing `flushingBallIds` and retrying with backoff on hung DB connections), and `tryFastDispatchBall()` enforces `maxOrderedBufferSize`. Post-deploy snapshot (`2026-12-26T10:57Z`, `worker.startedAt: 2026-12-26T10:45:57.381Z`): `totalGenerated: 339`, `totalSaved: 338`, `bufferedCount: 0`, `queueDepth: 1`, `backlogLagSeqs: 1`, `avgPersistMs: 354 ms`.
- **Earlier steady-state snapshot (2026-12-26T06:53Z):** `avgGenerationMs: 2039 ms`, `avgPersistMs: 320 ms`, `avgEndToEndMs: 3076 ms`, `backlogLagSeqs: 1`, `queueDepth: 0`, `status: "healthy"`, `lateTranscriptionChunks: 0`.
- **Measured live backlog drain (2026-12-26T07:34Z, post-restart):** `commentaryPerMin: 39` vs `simulatorPerMin: 20` (`backlogTrend: "draining"`, `busySessions: 3`, `totalRateLimitHits: 0`).

---

## 2. Ask the Match (Gemini 3.1 Flash Lite)

- **Status:** **Implemented, tested locally, and verified live in production** (`askMatch: true`; live `POST /api/matches/demo/ask` returned `200 {"answer":"India is currently at 29/5 after 2.5 overs. Suryakumar Yadav is on strike."}`).
- **Route:** Exact `POST /api/matches/:id/ask` (`{ question }` → `{ answer }`).
- **Grounding:** `buildAskMatchContext()` (`packages/db/src/matchContext.ts`) computes innings totals, CRR, top scorer, highest wicket-taker, batting/bowling figures (extras-aware; excludes run-outs/retired-out/obstructing-the-field from bowler wickets), the last **10** deliveries, and an explicit `unavailableData` list (weather, venue, toss, career stats, future outcomes) straight from PostgreSQL.
- **Safety:** User questions are tag-escaped (`<question>`) and treated strictly as untrusted input. Unsupported questions are refused without inventing facts.

---

## 3. Chat Moderation (Gemini 3.1 Flash Lite)

- **Status:** **Implemented, tested locally, and enabled in production** (`chatModeration: true` verified on live `/api/capabilities` as of `2026-12-26T10:36Z`; repo/Blueprint default remains `MODERATION_PROVIDER=unconfigured`).
- **Design:** Deterministic empty/control-char pre-check runs first (no LLM quota spent). `LlmModerationProvider` requests strict JSON `{"allowed": boolean, "reason"?: string}` validated with Zod.
- **Fail-closed guarantees:**
  - Blocked messages return HTTP **`422`**, are **never persisted**, **never queued**, and **never broadcast**.
  - Unconfigured provider, malformed JSON, schema failure, HTTP error, timeout, or Redis outage return HTTP **`503`** (propagating bounded upstream `429 Retry-After` from `1`–`3600` s).

---

## 4. Shared API-Side LLM Quotas

All API-side OpenAI-compatible LLM calls (Ask Match + chat moderation) share an atomic single-round-trip Redis Lua guard (`apps/api/src/middleware/llmQuota.ts`):
- `LLM_RPM_LIMIT = 12` (headroom below Gemini 3.1 Flash Lite's 15 RPM free-tier limit)
- `LLM_DAILY_LIMIT = 450` (headroom below 500 RPD free-tier limit, UTC-day rollout)
- `ASK_DAILY_LIMIT = 200` (reserves daily headroom specifically for chat moderation)
- `ASK_RATE_LIMIT = 10` per `60s` per IP
- No counter is incremented when any bucket is already exhausted, and Redis outages fail closed with `503` + `Retry-After: 10`.

---

## 5. Persistent AI-Powered Innings Summary Archive (G2)

- **Status:** **Verified live in production** (`f54a3da`: `GET /api/matches/demo/innings-history` returned `activeCycle: 54`, `cycle 53 inn 1: completed_with_summary`; `GET .../innings-summary?innings=1&cycle=53` returned `status: "ready"`, `source: "ai"`, `persisted: true`, `hasHeadline: true`, `hasScorecard: true`).
- **Routes:**
  - `GET /api/matches/:id/innings-history?limit=<1..100>` (ordered newest first, `cycle DESC, innings DESC`, distinguishing `completed_with_summary`, `completed_no_summary`, and `in_progress`).
  - `GET /api/matches/:id/innings-summary?innings=<1|2>&cycle=<int>=1` (returns AI recap, `persisted`/`cached` flags, deterministic `highlights`, and full isolated `scorecard` snapshot for that `(matchId, cycle, innings)`).
- **Generation, persistence & caching lifecycle:**
  1. `buildInningsSummaryContext()` (`packages/db/src/matchContext.ts`) computes authoritative team totals, full batting/bowling figures, real consecutive-wicket **partnerships**, **phase breakdowns** (`powerplay` 1–6, `middle` 7–15, `death` 16–20), **turning points** (wickets & `>=12`-run overs), and deterministic 3-highlight fallback strictly from `(matchId, cycle, innings)` balls.
  2. **PostgreSQL archive check first (`getSavedInningsSummary`):** Returns persisted valid AI summaries immediately (**0 LLM calls**), even after Redis flushes or if old balls were later pruned.
  3. Returns immediately with **0 LLM calls** when `deliveriesCount === 0` (`insufficient_data`) or when the innings is not completed (`in_progress`).
  4. **Redis 24h cache check (`summary:innings:<matchId>:<cycle>:<innings>`):** Promotes any valid Redis-only AI summary permanently into PostgreSQL (`saveInningsSummaryIfAbsent`).
  5. **Duplicate prevention (singleflight):** In-process `inFlight` map coalesces concurrent calls on one instance; Redis `SET NX EX 20` lock (`summary:innings:lock:*`, released via compare-and-delete Lua) prevents duplicate calls across instances, double-checking PostgreSQL and Redis after lock acquisition.
  6. Reuses shared atomic Redis Lua quota (`LLM_RPM_LIMIT=12`, `LLM_DAILY_LIMIT=450`), validates strict JSON with Zod (`inningsSummaryContentSchema`), persists via `INSERT ... ON CONFLICT DO NOTHING` (**never overwrites** a saved valid AI summary), and caches in Redis for `24h`.
  7. Failures, timeouts, malformed JSON, unconfigured LLM, or quota exhaustion degrade cleanly to `status: "fallback"`, `source: "deterministic"` with a `30s` Redis cooldown (`summary:innings:fail:*`) and never write fallback text into PostgreSQL.
- **Frontend (`InningsSummaryCard.tsx` + `InningsHistoryPanel.tsx`):** Strictly keyed on `(matchId, cycle, innings)` so stale recaps never appear. Users can browse older cycles, generate missing recaps on demand, read full isolated batting/bowling/partnerships/turning points, retry failures, and return to live innings with one click.

---

## 6. WebSocket Replay, Ordering & 50-Client Benchmark

- **Protocol:** `/ws?matchId=<id>&since=<seq>` with subscribe-first Redis Pub/Sub handoff (`MatchWebSocketHub` + `OrderedClientStream`) and single-pass JSON pre-serialization per room broadcast (`sendSerializedToClient`).
- **Recovery:** Sequence gaps trigger bounded PostgreSQL catch-up (`100ms`, max 10 retries); Redis reconnects coalesce follow-up replays via `needsReconnectRecovery`. Frontend `useMatchStream` pairs WS reconnect with online/visibility catch-up and exponential HTTP fallback polling (`4s` → `30s`).
- **Out-of-order commentary buffering:** `apps/web/src/lib/matchState.ts` buffers commentary events arriving ahead of their ball event (`pendingCommentaryBySeq`, bounded at `200` keys) and hydrates automatically when the ball or snapshot arrives.

### Isolated Local 50-Client Load Test (`scripts/loadtest-50-ws.mjs`)

> Executed locally against isolated `krikbuzz_test` + Redis DB `/1` on `main` @ `d92ebea` (**not** run against production).

| Metric | Measured Result | Requirement |
|---|---:|---:|
| Concurrent clients receiving all live balls | **50 / 50** (`300 / 300`) | 50 / 50 |
| Missing / duplicate / out-of-order / errors | **0 / 0 / 0 / 0** | 0 |
| Reconnect replay (`10` disconnected clients) | **10 / 10** | 10 / 10 |
| Broadcast latency `p50` / `p95` / `p99` / `max` | **35 / 63 / 68 / 69 ms** | `< 1000 ms` |
| Connect latency `p50` / `p95` / `max` | `712 / 893 / 897 ms` | — |
| Memory delta (RSS / heap) | `+0.57 MB` / `+11.26 MB` | Bounded |

---

## 7. Wicket Web Push Notifications (B1)

- **Status:** Implemented, tested locally, and enabled in live production (`wicketPush: true` on `/api/capabilities` and `/api/push/config` `enabled: true` as of `2026-12-26T10:36Z`; repo/Blueprint default `WEB_PUSH_ENABLED=false`). Real OS notification delivery remains user-confirmed.
- **Lifecycle:**
  - `appendNextBall()` enqueues a `WICKET_PUSH` outbox event atomically inside the delivery transaction **only** for genuine wickets when `WEB_PUSH_ENABLED=true`.
  - `WicketPushWorker` (`apps/worker/src/pushNotifications.ts`) claims `WICKET_PUSH` events with outbox lease fencing and records per-subscription `PushDelivery` claim leases (`PROCESSING` → `SENT` / `FAILED`) keyed by `(matchId, seq, subscriptionId)` so retries and crashes never emit duplicate notifications.
  - Permanently expired subscriptions (`404`/`410`) are automatically deleted; per-subscription errors (`400`/`413`) mark `FAILED` without blocking others; VAPID auth mismatches (`401`/`403`) fail fast.
  - Frontend (`WicketAlertsButton.tsx`) never prompts automatically on mount, skips redundant `requestPermission()` when already `"granted"`, compares against the current browser's `getLocalPushSubscription()` endpoint (showing `"Enable on this device"` if another device is subscribed), and uses `waitForActiveServiceWorker()` (`10s` timeout) plus `describePushError()`.

---

## 8. Voice Ask the Match & TTS (B3)

- **Status:** Implemented with verified live UI toggle and fallback messaging; physical microphone capture and TTS playback remain unverified on hardware.
- **Implementation (`AskMatchPanel.tsx`):**
  - Uses browser-native `SpeechRecognition` / `webkitSpeechRecognition` (`en-US`, single utterance) when available, populating the Ask Match input (never bypassing validation or grounding).
  - Uses `window.speechSynthesis` (`SpeechSynthesisUtterance`) with play/stop toggle buttons (`aria-pressed`) on rendered answers, cancelling recognition and speech on unmount.
  - Hides mic/TTS controls cleanly when unsupported and displays actionable text-only fallback errors (`"Voice input could not capture your question. Please type instead."`) when recognition fails or permission is denied.
