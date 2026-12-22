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

export const sinceQuerySchema = z.object({
  since: z.coerce.number().int().min(0).default(0),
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

export const chatRequestSchema = z.object({
  text: z.string().trim().min(1).max(500),
});

export const askRequestSchema = z.object({
  question: z.string().trim().min(1).max(500),
});

export const dismissalTypeSchema = z.enum(DISMISSAL_TYPES);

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
