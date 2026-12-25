import { config as loadDotenv } from "dotenv";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendNextBall,
  createPrismaClient,
  MatchStatus,
  OutboxStatus,
  type PrismaClient,
} from "@krikbuzz/db";
import { LlmProviderError, type LlmClient, type LlmCompleteRequest } from "@krikbuzz/shared";
import { CommentaryWorker, normalizeCommentaryLine } from "./commentary.js";

function getTestDbUrl(): string {
  loadDotenv({ override: false });
  if (process.env["NODE_ENV"] !== "test") {
    throw new Error('NODE_ENV must be "test"');
  }
  const dbUrl = process.env["TEST_DATABASE_URL"];
  if (!dbUrl) throw new Error("TEST_DATABASE_URL is required");
  const dbName = new URL(dbUrl).pathname.replace(/^\//, "").split("?")[0] ?? "";
  if (!dbName.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL db "${dbName}" must end with "_test"`);
  }
  return dbUrl;
}

describe("asynchronous AI ball commentary worker", () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient(getTestDbUrl());
  });

  beforeEach(async () => {
    await prisma.outboxEvent.deleteMany({});
    await prisma.ball.deleteMany({});
    await prisma.match.deleteMany({});
    await prisma.match.create({
      data: {
        id: "demo",
        name: "IND vs AUS",
        teamA: "India",
        teamB: "Australia",
        status: MatchStatus.LIVE,
        oversLimit: 20,
        nextSeq: 1,
        cycle: 1,
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("normalizes commentary output to one concise sentence", () => {
    expect(
      normalizeCommentaryLine('  "Smacked through cover! Great timing. Crowd erupts." '),
    ).toBe("Smacked through cover!");
    expect(normalizeCommentaryLine("   ")).toBeNull();
    expect(normalizeCommentaryLine("a".repeat(300))?.length).toBeLessThanOrEqual(240);
  });

  it("passes ball-only context, prevents duplicates, and retries after transient failure", async () => {
    const b1 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.65, // boundary 4
    });

    const captured: LlmCompleteRequest[] = [];
    let shouldFail = true;

    const flakyLlm: LlmClient = {
      name: "fake-llm",
      model: "fake-model",
      async complete(req) {
        captured.push(req);
        if (shouldFail) {
          throw new LlmProviderError("Temporary 503", "HTTP_ERROR", 503);
        }
        return { text: "Punched cleanly through the gap for four.", model: "fake-model" };
      },
    };

    const worker = new CommentaryWorker({
      prisma,
      llm: flakyLlm,
      retryBaseMs: 500,
    });

    // Tick 1: fails -> ball remains persisted & unblocked with commentary = null
    const t1 = await worker.tick(1000);
    expect(t1.failed).toBe(1);
    expect(t1.generated).toBe(0);

    const ballAfterFail = await prisma.ball.findUnique({ where: { id: b1.ball.id } });
    expect(ballAfterFail?.seq).toBe(1);
    expect(ballAfterFail?.commentary).toBeNull();

    // Tick 2 before backoff elapses -> skipped cleanly
    const t2 = await worker.tick(1200);
    expect(t2.backoffSkipped).toBe(1);

    // Tick 3 after backoff & provider recovery -> persists commentary + outbox event
    shouldFail = false;
    const t3 = await worker.tick(2000);
    expect(t3.generated).toBe(1);

    const ballSaved = await prisma.ball.findUnique({ where: { id: b1.ball.id } });
    expect(ballSaved?.commentary).toBe("Punched cleanly through the gap for four.");
    expect(ballSaved?.commentaryAt).not.toBeNull();

    // Prompt must contain ONLY the delivery JSON (no fabricated team scores/totals)
    const userContent = captured[0]!.messages[1]!.content;
    expect(userContent).toContain('"batter"');
    expect(userContent).toContain('"bowler"');
    expect(userContent).not.toContain('"innings1"');
    expect(userContent).not.toContain('"topScorer"');

    // Outbox event created with seq=null so ball stream order is untouched
    const outbox = await prisma.outboxEvent.findMany({
      where: { eventType: "COMMENTARY_UPDATED" },
    });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.seq).toBeNull();
    expect(outbox[0]?.status).toBe(OutboxStatus.PENDING);

    // Tick 4: already has commentary -> does NOT regenerate or duplicate
    const callsBefore = captured.length;
    const t4 = await worker.tick(5000);
    expect(t4.inspected).toBe(0);
    expect(captured.length).toBe(callsBefore);
  });

  it("scopes commentary generation to the active cycle and honors shouldPoll idle gating", async () => {
    // Insert a ball in cycle 1, then advance the match to cycle 2 and add a cycle 2 ball.
    const cycle1Ball = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.2,
    });
    await prisma.match.update({ where: { id: "demo" }, data: { cycle: 2 } });
    const cycle2Ball = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.65,
    });

    let llmCalls = 0;
    const llm: LlmClient = {
      name: "fake-llm",
      model: "fake-model",
      async complete() {
        llmCalls += 1;
        return { text: "Clean strike into the gap.", model: "fake-model" };
      },
    };

    const worker = new CommentaryWorker({
      prisma,
      llm,
      pollIntervalMs: 20,
      shouldPoll: () => false,
    });

    // Only active-cycle ball (cycle 2) should be processed; cycle 1 ball is skipped
    const tickRes = await worker.tick(1000);
    expect(tickRes.inspected).toBe(1);
    expect(tickRes.generated).toBe(1);
    expect(llmCalls).toBe(1);

    const [savedC1, savedC2] = await Promise.all([
      prisma.ball.findUnique({ where: { id: cycle1Ball.ball.id } }),
      prisma.ball.findUnique({ where: { id: cycle2Ball.ball.id } }),
    ]);
    expect(savedC1?.commentary).toBeNull();
    expect(savedC2?.commentary).toBe("Clean strike into the gap.");

    // Subsequent tick finds no more active-cycle balls needing commentary
    const nextTick = await worker.tick(2000);
    expect(nextTick.inspected).toBe(0);
    expect(llmCalls).toBe(1);

    // Add another cycle 2 ball; when shouldPoll returns false, background timer does not run tick()
    const cycle2Ball2 = await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.5,
    });
    worker.start();
    await new Promise((r) => setTimeout(r, 80));
    await worker.stop();
    expect(llmCalls).toBe(1);
    expect(
      (await prisma.ball.findUnique({ where: { id: cycle2Ball2.ball.id } }))?.commentary,
    ).toBeNull();
  });

  it("awaits an in-flight tick cleanly when stop() is called", async () => {
    await appendNextBall(prisma, {
      matchId: "demo",
      autoLoop: true,
      rng: () => 0.65,
    });

    let finishLlm: (() => void) | null = null;
    let savedBeforeStopResolved = false;

    const worker = new CommentaryWorker({
      prisma,
      llm: {
        name: "slow-llm",
        model: "slow-model",
        complete: () =>
          new Promise((resolve) => {
            finishLlm = () => resolve({ text: "Waited for shutdown.", model: "slow-model" });
          }),
      },
      onCommentarySaved: () => {
        savedBeforeStopResolved = true;
      },
    });

    worker.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(finishLlm).not.toBeNull();

    let stopResolved = false;
    const stopPromise = worker.stop().then(() => {
      stopResolved = true;
    });

    // stop() must remain pending until the active tick finishes
    await new Promise((r) => setTimeout(r, 20));
    expect(stopResolved).toBe(false);

    finishLlm!();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(savedBeforeStopResolved).toBe(true);
  });

  it("pauses worker globally on HTTP 429, stops the batch immediately, honors Retry-After, and resumes cleanly", async () => {
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.2 });
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.4 });
    await appendNextBall(prisma, { matchId: "demo", autoLoop: true, rng: () => 0.65 });

    let mode: "429_header" | "429_no_header" | "ok" = "429_header";
    let llmCalls = 0;

    const worker = new CommentaryWorker({
      prisma,
      batchSize: 5,
      retryBaseMs: 1000,
      maxRateLimitBackoffMs: 4000,
      llm: {
        name: "rate-limited-llm",
        model: "fake-model",
        async complete() {
          llmCalls += 1;
          if (mode === "429_header") {
            throw new LlmProviderError("Rate limit exceeded", "HTTP_ERROR", 429, 10);
          }
          if (mode === "429_no_header") {
            throw new LlmProviderError("Rate limit exceeded", "HTTP_ERROR", 429);
          }
          return { text: "Worked nicely into the leg side.", model: "fake-model" };
        },
      },
    });

    // 1) First 429 with Retry-After=10s stops the 3-ball batch after ONE call
    const t1 = await worker.tick(10_000);
    expect(t1.inspected).toBe(3);
    expect(t1.failed).toBe(1);
    expect(t1.rateLimitPaused).toBe(true);
    expect(llmCalls).toBe(1);

    // 2) Ticks during the 10s global cooldown make ZERO LLM calls and do not inspect DB
    const tDuring = await worker.tick(15_000);
    expect(tDuring.inspected).toBe(0);
    expect(tDuring.rateLimitPaused).toBe(true);
    expect(llmCalls).toBe(1);

    // 3) After 10s cooldown expires, a 429 WITHOUT Retry-After applies bounded exponential backoff (1s -> 2s)
    mode = "429_no_header";
    const t2 = await worker.tick(20_000);
    expect(t2.failed).toBe(1);
    expect(t2.rateLimitPaused).toBe(true);
    expect(llmCalls).toBe(2);

    // Still paused at +1999ms (2s backoff for 2nd consecutive 429 hit)
    const tStillPaused = await worker.tick(21_999);
    expect(tStillPaused.rateLimitPaused).toBe(true);
    expect(llmCalls).toBe(2);

    // 4) Once cooldown expires and provider recovers, all 3 balls complete cleanly
    mode = "ok";
    const tRecovered = await worker.tick(22_000);
    expect(tRecovered.generated).toBe(3);
    expect(tRecovered.failed).toBe(0);
    expect(tRecovered.rateLimitPaused).toBeUndefined();
    expect(llmCalls).toBe(5);
  });
});
