import { z } from "zod";
import { DISMISSAL_TYPES } from "./cricket.js";
import { PREDICTION_BUCKETS } from "./predictions.js";

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
});

export const healthDetailsResponseSchema = z.object({
  status: z.enum(["ok", "error"]),
  database: z.enum(["connected", "disconnected"]),
  redis: z.enum(["connected", "disconnected"]),
});

/**
 * Signup explicitly omits `role` so client-supplied role escalation is stripped
 * and the server always assigns FAN.
 */
export const signupRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email()),
  password: z.string().min(8).max(128),
  name: z.string().trim().min(1).max(100),
});

export const loginRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email()),
  password: z.string().min(1).max(128),
});

export const DEFAULT_BALLS_PAGE_SIZE = 300;
export const MAX_BALLS_PAGE_SIZE = 500;

export const sinceQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
});

export const ballsQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_BALLS_PAGE_SIZE).optional(),
  cycle: z.coerce.number().int().min(1).optional(),
});

export const wsQuerySchema = z.object({
  matchId: z.string().trim().min(1).max(128),
  since: z.coerce.number().int().min(0).default(0),
});

export const predictionRequestSchema = z.object({
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(0),
  bucket: z.enum(PREDICTION_BUCKETS),
});

export const leaderboardQuerySchema = z.object({
  cycle: z.coerce.number().int().min(1).optional(),
});

export const chatRequestSchema = z.object({
  text: z.string().trim().min(1).max(500),
});

export const chatHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const askRequestSchema = z.object({
  question: z.string().trim().min(1).max(500),
});

export const dismissalTypeSchema = z.enum(DISMISSAL_TYPES);

export const ballStreamEventSchema = z.object({
  type: z.literal("ball"),
  eventId: z.string().trim().min(1).max(200).optional(),
  id: z.string().trim().min(1).max(128),
  matchId: z.string().trim().min(1).max(128),
  seq: z.number().int().min(1),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(0),
  ball: z.number().int().min(1),
  battingTeam: z.string().min(1),
  bowlingTeam: z.string().min(1),
  batter: z.string().min(1),
  bowler: z.string().min(1),
  runs: z.number().int().min(0),
  wideRuns: z.number().int().min(0),
  noBallRuns: z.number().int().min(0),
  byeRuns: z.number().int().min(0),
  legByeRuns: z.number().int().min(0),
  penaltyRuns: z.number().int().min(0),
  extras: z.number().int().min(0),
  totalRuns: z.number().int().min(0),
  wicket: z.boolean(),
  dismissalType: dismissalTypeSchema.nullable().optional(),
  dismissedBatter: z.string().min(1).nullable().optional(),
  legalBall: z.boolean(),
  commentary: z.string().nullable().optional(),
  commentaryAt: z.string().nullable().optional(),
  timestamp: z.string().min(1),
});

export type BallStreamEvent = z.infer<typeof ballStreamEventSchema>;

export const chatStreamEventSchema = z.object({
  type: z.literal("chat"),
  eventId: z.string().trim().min(1).max(200).optional(),
  id: z.string().trim().min(1).max(128),
  matchId: z.string().trim().min(1).max(128),
  userId: z.string().trim().min(1).max(128),
  userName: z.string().trim().min(1).max(100),
  text: z.string().min(1).max(500),
  createdAt: z.string().min(1),
});

export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>;

export const leaderboardStreamEventSchema = z.object({
  type: z.literal("leaderboard"),
  eventId: z.string().trim().min(1).max(200).optional(),
  matchId: z.string().trim().min(1).max(128),
  cycle: z.number().int().min(1).optional(),
  innings: z.union([z.literal(1), z.literal(2)]).optional(),
  over: z.number().int().min(0).optional(),
  settledCount: z.number().int().min(0).optional(),
});

export type LeaderboardStreamEvent = z.infer<typeof leaderboardStreamEventSchema>;

export const commentaryStreamEventSchema = z.object({
  type: z.literal("commentary"),
  eventId: z.string().trim().min(1).max(200).optional(),
  matchId: z.string().trim().min(1).max(128),
  seq: z.number().int().min(1),
  commentary: z.string().trim().min(1).max(400),
  commentaryAt: z.string().min(1),
});

export type CommentaryStreamEvent = z.infer<typeof commentaryStreamEventSchema>;

export const askResponseSchema = z.object({
  answer: z.string().min(1),
});

export const inningsSummaryQuerySchema = z.object({
  innings: z.coerce
    .number()
    .int()
    .refine((v): v is 1 | 2 => v === 1 || v === 2, "innings must be 1 or 2"),
  cycle: z.coerce.number().int().min(1).optional(),
});

export const inningsSummaryContentSchema = z.object({
  headline: z.string().trim().min(1).max(140),
  overview: z.string().trim().min(1).max(700),
  batting: z.string().trim().min(1).max(450),
  bowling: z.string().trim().min(1).max(450),
  turningPoints: z.string().trim().min(1).max(450).nullable(),
});

export const inningsSummaryHighlightsSchema = z.object({
  topScorer: z
    .object({
      batter: z.string().min(1),
      runs: z.number().int().min(0),
      balls: z.number().int().min(0),
    })
    .nullable(),
  bestBowler: z
    .object({
      bowler: z.string().min(1),
      wickets: z.number().int().min(0),
      runs: z.number().int().min(0),
      overs: z.string().min(1),
    })
    .nullable(),
  totalBoundaries: z.number().int().min(0),
  totalFours: z.number().int().min(0),
  totalSixes: z.number().int().min(0),
});

export const inningsSummaryScorecardSchema = z.object({
  battingTeam: z.string().min(1),
  bowlingTeam: z.string().min(1),
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0),
  overs: z.string().min(1),
  runRate: z.number().min(0),
  extras: z.number().int().min(0),
  target: z.number().int().min(1).nullable(),
  chaseOutcome: z.string().nullable(),
  battingFigures: z.array(
    z.object({
      batter: z.string().min(1),
      runs: z.number().int().min(0),
      ballsFaced: z.number().int().min(0),
      fours: z.number().int().min(0),
      sixes: z.number().int().min(0),
      dismissed: z.boolean(),
      dismissalType: z.string().nullable(),
    }),
  ),
  bowlingFigures: z.array(
    z.object({
      bowler: z.string().min(1),
      overs: z.string().min(1),
      runsConceded: z.number().int().min(0),
      wickets: z.number().int().min(0),
      economy: z.number().min(0),
    }),
  ),
  topPartnerships: z.array(
    z.object({
      wicketNumber: z.number().int().min(1),
      runs: z.number().int().min(0),
      legalBalls: z.number().int().min(0),
      overs: z.string().min(1),
      battersInvolved: z.array(z.string()),
      broken: z.boolean(),
      dismissedBatter: z.string().nullable(),
      brokenAtOver: z.string().nullable(),
      bowler: z.string().nullable(),
    }),
  ),
  turningPoints: z.array(
    z.object({
      type: z.enum(["wicket", "big_over"]),
      over: z.string().min(1),
      description: z.string().min(1),
      scoreAfter: z.string().min(1),
    }),
  ),
});

export const inningsSummaryResponseSchema = z.object({
  matchId: z.string().min(1),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  status: z.enum(["ready", "in_progress", "insufficient_data", "fallback"]),
  source: z.enum(["ai", "deterministic"]),
  cached: z.boolean(),
  persisted: z.boolean().optional(),
  generatedAt: z.string().nullable(),
  reason: z
    .enum([
      "not_completed",
      "insufficient_data",
      "unconfigured",
      "rate_limited",
      "unavailable",
      "generation_in_progress",
    ])
    .optional(),
  summary: inningsSummaryContentSchema.nullable(),
  highlights: inningsSummaryHighlightsSchema,
  scorecard: inningsSummaryScorecardSchema.optional(),
});

export const inningsHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(40),
});

export const inningsHistoryEntrySchema = z.object({
  matchId: z.string().min(1),
  cycle: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  battingTeam: z.string().nullable(),
  bowlingTeam: z.string().nullable(),
  deliveries: z.number().int().min(0),
  runs: z.number().int().min(0),
  wickets: z.number().int().min(0),
  legalBalls: z.number().int().min(0),
  overs: z.string().min(1),
  completed: z.boolean(),
  status: z.enum(["completed_with_summary", "completed_no_summary", "in_progress"]),
  hasSummary: z.boolean(),
  summarySource: z.enum(["ai"]).nullable(),
  generatedAt: z.string().nullable(),
});

export const inningsHistoryResponseSchema = z.object({
  matchId: z.string().min(1),
  activeCycle: z.number().int().min(1),
  entries: z.array(inningsHistoryEntrySchema),
});

export type InningsSummaryQuery = z.infer<typeof inningsSummaryQuerySchema>;
export type InningsSummaryContent = z.infer<typeof inningsSummaryContentSchema>;
export type InningsSummaryHighlights = z.infer<typeof inningsSummaryHighlightsSchema>;
export type InningsSummaryScorecard = z.infer<typeof inningsSummaryScorecardSchema>;
export type InningsSummaryResponse = z.infer<typeof inningsSummaryResponseSchema>;
export type InningsHistoryQuery = z.infer<typeof inningsHistoryQuerySchema>;
export type InningsHistoryEntry = z.infer<typeof inningsHistoryEntrySchema>;
export type InningsHistoryResponse = z.infer<typeof inningsHistoryResponseSchema>;

export const capabilitiesResponseSchema = z.object({
  chatModeration: z.boolean(),
  askMatch: z.boolean(),
  commentary: z.boolean(),
  wicketPush: z.boolean().optional(),
});

export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;

const BASE64URL_REGEX = /^[A-Za-z0-9_-]+=*$/;

export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((value) => {
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" && parsed.hostname.length > 0;
      } catch {
        return false;
      }
    }, "Push endpoint must be a valid HTTPS URL"),
  keys: z.object({
    p256dh: z
      .string()
      .trim()
      .min(20)
      .max(256)
      .regex(BASE64URL_REGEX, "Invalid p256dh key encoding"),
    auth: z
      .string()
      .trim()
      .min(8)
      .max(128)
      .regex(BASE64URL_REGEX, "Invalid auth key encoding"),
  }),
});

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().trim().min(1).max(2048),
});

export type PushUnsubscribeInput = z.infer<typeof pushUnsubscribeSchema>;

export const pushConfigResponseSchema = z.object({
  enabled: z.boolean(),
  publicKey: z.string().min(1).nullable(),
});

export type PushConfigResponse = z.infer<typeof pushConfigResponseSchema>;

export const wicketPushPayloadSchema = z.object({
  type: z.literal("wicket_push"),
  eventId: z.string().trim().min(1).max(200),
  matchId: z.string().trim().min(1).max(128),
  matchName: z.string().trim().min(1).max(200),
  seq: z.number().int().min(1),
  innings: z.union([z.literal(1), z.literal(2)]),
  over: z.number().int().min(0),
  ball: z.number().int().min(1),
  battingTeam: z.string().min(1),
  bowlingTeam: z.string().min(1),
  batter: z.string().min(1),
  bowler: z.string().min(1),
  dismissalType: dismissalTypeSchema.nullable().optional(),
  dismissedBatter: z.string().min(1).nullable().optional(),
  score: z.string().min(1).max(64),
});

export type WicketPushPayload = z.infer<typeof wicketPushPayloadSchema>;

export const matchIdParamSchema = z.object({
  id: z.string().trim().min(1).max(128),
});

export const simulateRequestSchema = z
  .object({
    runs: z.number().int().min(0).max(12).optional(),
    wideRuns: z.number().int().min(0).max(10).optional(),
    noBallRuns: z.number().int().min(0).max(5).optional(),
    byeRuns: z.number().int().min(0).max(10).optional(),
    legByeRuns: z.number().int().min(0).max(10).optional(),
    penaltyRuns: z.number().int().min(0).max(10).optional(),
    wicket: z.boolean().optional(),
    dismissalType: dismissalTypeSchema.nullable().optional(),
    dismissedBatter: z.string().trim().min(1).max(100).nullable().optional(),
    autoLoop: z.boolean().optional(),
  })
  .optional();

export type SignupRequest = z.infer<typeof signupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type PredictionRequest = z.infer<typeof predictionRequestSchema>;
export type ChatRequest = z.infer<typeof chatRequestSchema>;
export type AskRequest = z.infer<typeof askRequestSchema>;
export type SimulateRequest = z.infer<typeof simulateRequestSchema>;
