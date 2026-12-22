import { describe, expect, it } from "vitest";
import { loadEnv } from "../lib/env.js";

const VALID_BASE = {
  NODE_ENV: "development",
  PORT: "4000",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/krikbuzz",
  REDIS_URL: "redis://localhost:6379/0",
  JWT_SECRET: "a-very-long-random-secret-key-for-testing-1234",
};

describe("loadEnv validation", () => {
  it("loads valid development defaults (24h JWT expiry, localhost:5173 CORS)", () => {
    const env = loadEnv({
      NODE_ENV: "development",
      DATABASE_URL: VALID_BASE.DATABASE_URL,
      JWT_SECRET: VALID_BASE.JWT_SECRET,
    });

    expect(env.port).toBe(4000);
    expect(env.jwtExpiresIn).toBe("24h");
    expect(env.corsOrigins).toEqual(["http://localhost:5173"]);
    expect(env.redisUrl).toBe("redis://localhost:6379/0");
    expect(env.authRateLimit.windowSeconds).toBe(900);
  });

  it("parses comma-separated CORS_ORIGIN allowlist", () => {
    const env = loadEnv({
      ...VALID_BASE,
      NODE_ENV: "production",
      CORS_ORIGIN: "https://app.example.com, https://admin.example.com ",
      JWT_EXPIRES_IN: "12h",
    });

    expect(env.corsOrigins).toEqual([
      "https://app.example.com",
      "https://admin.example.com",
    ]);
    expect(env.jwtExpiresIn).toBe("12h");
  });

  it("rejects missing or short JWT_SECRET", () => {
    expect(() =>
      loadEnv({ ...VALID_BASE, JWT_SECRET: "too-short" }),
    ).toThrow(/JWT_SECRET/);
    expect(() =>
      loadEnv({ ...VALID_BASE, JWT_SECRET: undefined }),
    ).toThrow(/JWT_SECRET/);
  });

  it("requires explicit non-wildcard CORS_ORIGIN and REDIS_URL in production", () => {
    expect(() =>
      loadEnv({ ...VALID_BASE, NODE_ENV: "production", CORS_ORIGIN: undefined }),
    ).toThrow(/CORS_ORIGIN/);

    expect(() =>
      loadEnv({ ...VALID_BASE, NODE_ENV: "production", CORS_ORIGIN: "*" }),
    ).toThrow(/wildcard/);

    expect(() =>
      loadEnv({
        ...VALID_BASE,
        NODE_ENV: "production",
        CORS_ORIGIN: "https://app.example.com",
        REDIS_URL: undefined,
      }),
    ).toThrow(/REDIS_URL/);
  });

  it("rejects invalid JWT_EXPIRES_IN and TRUST_PROXY values", () => {
    expect(() =>
      loadEnv({ ...VALID_BASE, JWT_EXPIRES_IN: "forever" }),
    ).toThrow(/JWT_EXPIRES_IN/);

    expect(() =>
      loadEnv({ ...VALID_BASE, TRUST_PROXY: "invalid" }),
    ).toThrow(/TRUST_PROXY/);
  });
});
