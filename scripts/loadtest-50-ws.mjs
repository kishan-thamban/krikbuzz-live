/**
 * Reproducible isolated 50-client WebSocket fan-out and replay load test.
 *
 * SAFETY:
 *   - Strictly refuses non-localhost PostgreSQL or Redis hosts.
 *   - Requires a PostgreSQL database name ending with `_test` (defaults to `krikbuzz_test`).
 *   - Requires Redis DB `/1` (or a non-zero test DB index) so dev/prod data is never touched.
 *   - Never targets the public production API or WebSocket URL.
 *
 * Prerequisites:
 *   1. Local PostgreSQL (`krikbuzz_test` migrated) and Redis running.
 *   2. Workspace built: `pnpm build`.
 *
 * Run (Windows PowerShell 5.1):
 *   $env:TEST_DATABASE_URL="postgresql://krikbuzz:krikbuzz_dev@localhost:5432/krikbuzz_test"
 *   $env:TEST_REDIS_URL="redis://127.0.0.1:6379/1"
 *   node scripts/loadtest-50-ws.mjs
 */
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const reqApi = createRequire(path.join(repoRoot, "apps/api/package.json"));
const { Redis } = reqApi("ioredis");
const { WebSocket } = reqApi("ws");

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const rawDb = process.env.TEST_DATABASE_URL;
const rawRedis = process.env.TEST_REDIS_URL;

if (!rawDb || !rawRedis) {
  throw new Error(
    "TEST_DATABASE_URL and TEST_REDIS_URL are required (refusing to default to dev/prod).",
  );
}

const dbUrl = new URL(rawDb);
const rdUrl = new URL(rawRedis);
if (!LOCAL_HOSTS.has(dbUrl.hostname)) {
  throw new Error(`Refusing non-local PostgreSQL host "${dbUrl.hostname}".`);
}
if (!LOCAL_HOSTS.has(rdUrl.hostname)) {
  throw new Error(`Refusing non-local Redis host "${rdUrl.hostname}".`);
}

const dbName = dbUrl.pathname.replace(/^\//, "").split("?")[0] ?? "";
if (!dbName.endsWith("_test")) {
  throw new Error(`TEST_DATABASE_URL database "${dbName}" must end with "_test".`);
}
const redisDb = rdUrl.pathname.replace(/^\//, "").split("?")[0] ?? "0";
if (redisDb === "" || redisDb === "0") {
  throw new Error(`TEST_REDIS_URL must use a dedicated non-zero test DB (e.g. /1), got "/${redisDb}".`);
}

const { createPrismaClient, appendNextBall, MatchStatus } = await import(
  pathToFileURL(path.join(repoRoot, "packages/db/dist/index.js")).href
);
const { createApp } = await import(pathToFileURL(path.join(repoRoot, "apps/api/dist/app.js")).href);
const { loadEnv } = await import(pathToFileURL(path.join(repoRoot, "apps/api/dist/lib/env.js")).href);
const { MatchWebSocketHub } = await import(
  pathToFileURL(path.join(repoRoot, "apps/api/dist/ws/hub.js")).href
);
const { OutboxRelay } = await import(
  pathToFileURL(path.join(repoRoot, "apps/worker/dist/outboxRelay.js")).href
);

const MATCH_ID = "loadtest_50_ws";
const VIEWER_COUNT = 50;
const SEED_BALLS = 2;
const LIVE_BALLS = 6;
const RECONNECT_COUNT = 10;
const REPLAY_BALLS = 2;
const MAX_ALLOWED_LATENCY_MS = 1000;

const env = loadEnv({
  NODE_ENV: "test",
  PORT: "4099",
  DATABASE_URL: dbUrl.toString(),
  REDIS_URL: rdUrl.toString(),
  JWT_SECRET: "local-load-test-only-secret-at-least-32-chars",
  CORS_ORIGIN: "http://localhost:5173",
  MODERATION_PROVIDER: "unconfigured",
  COMMENTARY_ENABLED: "false",
  WEB_PUSH_ENABLED: "false",
  EMBED_WORKER: "false",
});

const prisma = createPrismaClient(dbUrl.toString());
const redis = new Redis(rdUrl.toString());
const redisSub = new Redis(rdUrl.toString());

const app = createApp({ env, prisma, redis, llmClient: null, commentaryEnabled: false });
const server = http.createServer(app);
const hub = new MatchWebSocketHub({
  server,
  prisma,
  redisSub,
  heartbeatIntervalMs: 0,
});
const relay = new OutboxRelay({
  prisma,
  redis,
  pollIntervalMs: 250,
});

const openSockets = new Set();
let connectionErrors = 0;

function openViewer(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    openSockets.add(ws);
    const received = new Map();
    const seqOrder = [];
    let duplicates = 0;
    const tOpenStart = Date.now();
    let openMs = 0;

    ws.once("close", () => {
      openSockets.delete(ws);
    });
    ws.on("error", (err) => {
      connectionErrors += 1;
      if (ws.readyState === WebSocket.CONNECTING) {
        reject(err);
      }
    });
    ws.on("open", () => {
      openMs = Date.now() - tOpenStart;
      resolve({
        ws,
        get openMs() {
          return openMs;
        },
        received,
        seqOrder,
        get duplicates() {
          return duplicates;
        },
      });
    });
    ws.on("message", (raw) => {
      const now = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (msg.type === "ball" && typeof msg.seq === "number") {
        if (received.has(msg.seq)) {
          duplicates += 1;
        } else {
          received.set(msg.seq, now);
        }
        seqOrder.push(msg.seq);
      }
    });
  });
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

let exitCode = 0;
try {
  await prisma.outboxEvent.deleteMany({ where: { matchId: MATCH_ID } });
  await prisma.ball.deleteMany({ where: { matchId: MATCH_ID } });
  await prisma.match.deleteMany({ where: { id: MATCH_ID } });

  await prisma.match.create({
    data: {
      id: MATCH_ID,
      name: "Load Test 50 WS",
      teamA: "India",
      teamB: "Australia",
      status: MatchStatus.LIVE,
      oversLimit: 20,
      nextSeq: 1,
      cycle: 1,
    },
  });

  // Seed initial deliveries and flush their outbox rows so live phase starts at seq = SEED_BALLS + 1.
  for (let i = 0; i < SEED_BALLS; i += 1) {
    await appendNextBall(prisma, { matchId: MATCH_ID, autoLoop: true, rng: () => 0.2 });
  }
  await relay.tick();
  await relay.tick();

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const memBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();

  const viewers = await Promise.all(
    Array.from({ length: VIEWER_COUNT }, () =>
      openViewer(`ws://127.0.0.1:${port}/ws?matchId=${MATCH_ID}&since=${SEED_BALLS}`),
    ),
  );

  const commitTimes = new Map();
  const latencies = [];
  const tPhaseStart = Date.now();

  for (let i = 0; i < LIVE_BALLS; i += 1) {
    const res = await appendNextBall(prisma, {
      matchId: MATCH_ID,
      autoLoop: true,
      rng: () => 0.35 + i * 0.08,
    });
    commitTimes.set(res.ball.seq, Date.now());
    await relay.tick();
    await new Promise((r) => setTimeout(r, 120));
  }

  await relay.tick();
  await new Promise((r) => setTimeout(r, 350));
  const phaseMs = Date.now() - tPhaseStart;
  const expectedSeqs = Array.from({ length: LIVE_BALLS }, (_, i) => i + SEED_BALLS + 1);
  const lastLiveSeq = SEED_BALLS + LIVE_BALLS;

  let clientsComplete = 0;
  let totalDuplicates = 0;
  let outOfOrderClients = 0;
  let missingEvents = 0;

  for (const v of viewers) {
    totalDuplicates += v.duplicates;
    const isStrict = v.seqOrder.every((s, idx) => idx === 0 || s > v.seqOrder[idx - 1]);
    if (!isStrict) outOfOrderClients += 1;
    const hasAll = expectedSeqs.every((seq) => v.received.has(seq));
    if (hasAll) clientsComplete += 1;
    else missingEvents += expectedSeqs.filter((seq) => !v.received.has(seq)).length;
    for (const seq of expectedSeqs) {
      const recvAt = v.received.get(seq);
      const commitAt = commitTimes.get(seq);
      if (recvAt !== undefined && commitAt !== undefined) {
        latencies.push(Math.max(0, recvAt - commitAt));
      }
    }
  }

  // Disconnect RECONNECT_COUNT clients, commit REPLAY_BALLS more balls, reconnect and verify ordered replay.
  for (let i = 0; i < RECONNECT_COUNT; i += 1) {
    viewers[i].ws.close();
  }
  await new Promise((r) => setTimeout(r, 100));
  for (let i = 0; i < REPLAY_BALLS; i += 1) {
    await appendNextBall(prisma, { matchId: MATCH_ID, autoLoop: true, rng: () => 0.5 });
  }
  await relay.tick();
  await relay.tick();
  await new Promise((r) => setTimeout(r, 150));

  const reconnected = await Promise.all(
    Array.from({ length: RECONNECT_COUNT }, () =>
      openViewer(`ws://127.0.0.1:${port}/ws?matchId=${MATCH_ID}&since=${lastLiveSeq}`),
    ),
  );
  await new Promise((r) => setTimeout(r, 300));
  const expectedReplay = Array.from({ length: REPLAY_BALLS }, (_, i) => lastLiveSeq + i + 1);
  const replayOk = reconnected.filter(
    (v) =>
      v.seqOrder.length === expectedReplay.length &&
      v.seqOrder.every((s, idx) => s === expectedReplay[idx]) &&
      v.duplicates === 0,
  ).length;

  const memAfter = process.memoryUsage();
  const cpuDelta = process.cpuUsage(cpuBefore);
  const redisInfo = await redis.info("memory");
  const usedMemMatch = redisInfo.match(/used_memory_human:([^\r\n]+)/);

  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const p99 = percentile(latencies, 99);
  const maxLatency = latencies.length ? Math.max(...latencies) : null;

  const failures = [];
  if (connectionErrors > 0) failures.push(`connectionErrors=${connectionErrors}`);
  if (clientsComplete !== VIEWER_COUNT) failures.push(`clientsWithAllBalls=${clientsComplete}/${VIEWER_COUNT}`);
  if (missingEvents > 0) failures.push(`missingEvents=${missingEvents}`);
  if (totalDuplicates > 0) failures.push(`totalDuplicates=${totalDuplicates}`);
  if (outOfOrderClients > 0) failures.push(`outOfOrderClients=${outOfOrderClients}`);
  if (replayOk !== RECONNECT_COUNT) failures.push(`reconnectReplayOk=${replayOk}/${RECONNECT_COUNT}`);
  if (p99 === null || p99 >= MAX_ALLOWED_LATENCY_MS) {
    failures.push(`p99LatencyMs=${p99} >= ${MAX_ALLOWED_LATENCY_MS}`);
  }
  if (maxLatency === null || maxLatency >= MAX_ALLOWED_LATENCY_MS) {
    failures.push(`maxLatencyMs=${maxLatency} >= ${MAX_ALLOWED_LATENCY_MS}`);
  }

  const report = {
    passed: failures.length === 0,
    failures,
    target: `ws://127.0.0.1:${port}/ws?matchId=${MATCH_ID}`,
    database: dbName,
    redisDb: `/${redisDb}`,
    viewers: VIEWER_COUNT,
    liveBallsPublished: LIVE_BALLS,
    totalLiveDeliveriesExpected: VIEWER_COUNT * LIVE_BALLS,
    totalLiveDeliveriesReceived: latencies.length,
    clientsWithAllBalls: `${clientsComplete}/${VIEWER_COUNT}`,
    missingEvents,
    totalDuplicates,
    outOfOrderClients,
    connectionErrors,
    reconnectReplayOk: `${replayOk}/${RECONNECT_COUNT}`,
    connectLatencyMs: {
      p50: percentile(viewers.map((v) => v.openMs), 50),
      p95: percentile(viewers.map((v) => v.openMs), 95),
      max: Math.max(...viewers.map((v) => v.openMs)),
    },
    broadcastLatencyMs: {
      samples: latencies.length,
      p50,
      p95,
      p99,
      max: maxLatency,
      thresholdMs: MAX_ALLOWED_LATENCY_MS,
    },
    phaseMs,
    memoryRssDeltaMb: Number(((memAfter.rss - memBefore.rss) / (1024 * 1024)).toFixed(2)),
    memoryHeapDeltaMb: Number(((memAfter.heapUsed - memBefore.heapUsed) / (1024 * 1024)).toFixed(2)),
    cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
    cpuSysMs: Number((cpuDelta.system / 1000).toFixed(1)),
    redisUsedMemory: usedMemMatch ? usedMemMatch[1].trim() : "unknown",
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    exitCode = 1;
  }
} finally {
  for (const ws of Array.from(openSockets)) {
    try {
      ws.close();
    } catch {
      // Ignore socket close errors during teardown.
    }
  }
  await relay.stop().catch(() => undefined);
  await hub.close().catch(() => undefined);
  await new Promise((r) => server.close(() => r()));
  await prisma.outboxEvent.deleteMany({ where: { matchId: MATCH_ID } }).catch(() => undefined);
  await prisma.ball.deleteMany({ where: { matchId: MATCH_ID } }).catch(() => undefined);
  await prisma.match.deleteMany({ where: { id: MATCH_ID } }).catch(() => undefined);
  await redisSub.quit().catch(() => undefined);
  await redis.quit().catch(() => undefined);
  await prisma.$disconnect().catch(() => undefined);
}

process.exitCode = exitCode;
