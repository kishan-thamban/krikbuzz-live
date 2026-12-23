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
});
