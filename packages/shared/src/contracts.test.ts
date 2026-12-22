import { describe, expect, it } from "vitest";
import {
  healthResponseSchema,
  loginRequestSchema,
  predictionRequestSchema,
  signupRequestSchema,
  sinceQuerySchema,
} from "./contracts.js";

describe("shared API contract schemas", () => {
  it("normalizes email and strips role on signup", () => {
    const parsed = signupRequestSchema.parse({
      email: "  Fan@Example.COM ",
      password: "Password123!",
      name: "  Priya  ",
      role: "admin",
    });

    expect(parsed).toEqual({
      email: "fan@example.com",
      password: "Password123!",
      name: "Priya",
    });
    expect("role" in parsed).toBe(false);
  });

  it("rejects short passwords and invalid emails", () => {
    expect(
      signupRequestSchema.safeParse({
        email: "bad-email",
        password: "Password123!",
        name: "Test",
      }).success,
    ).toBe(false);

    expect(
      signupRequestSchema.safeParse({
        email: "a@b.com",
        password: "short",
        name: "Test",
      }).success,
    ).toBe(false);
  });

  it("validates prediction buckets, health, login, and since query", () => {
    expect(healthResponseSchema.parse({ status: "ok" })).toEqual({ status: "ok" });
    expect(
      loginRequestSchema.parse({ email: " USER@EXAMPLE.COM ", password: "x" }),
    ).toEqual({ email: "user@example.com", password: "x" });
    expect(
      predictionRequestSchema.parse({ innings: 1, over: 0, bucket: "0-5" }),
    ).toEqual({ innings: 1, over: 0, bucket: "0-5" });
    expect(
      predictionRequestSchema.safeParse({ innings: 1, over: 0, bucket: "0-4" })
        .success,
    ).toBe(false);
    expect(sinceQuerySchema.parse({})).toEqual({ since: 0 });
    expect(sinceQuerySchema.parse({ since: "12" })).toEqual({ since: 12 });
    expect(sinceQuerySchema.safeParse({ since: "-1" }).success).toBe(false);
  });
});
