function parseDbName(rawUrl: string): string {
  const url = new URL(rawUrl);
  const name = url.pathname.replace(/^\//, "").split("?")[0] ?? "";
  return name;
}

function normalizeRedisIdentity(rawUrl: string): string {
  const url = new URL(rawUrl);
  const hostname = url.hostname.toLowerCase();
  const port = url.port || "6379";
  const dbPath = url.pathname.replace(/^\//, "");
  const dbIndex = dbPath === "" ? "0" : dbPath;
  return `${hostname}:${port}/${dbIndex}`;
}

export interface ValidatedTestEnv {
  testDatabaseUrl: string;
  testRedisUrl: string;
}

export function assertIsolatedTestEnv(
  source: Record<string, string | undefined> = process.env,
): ValidatedTestEnv {
  if (source["NODE_ENV"] !== "test") {
    throw new Error(
      `Test isolation failed: NODE_ENV must be "test" (got "${source["NODE_ENV"] ?? ""}")`,
    );
  }

  const testDatabaseUrl = source["TEST_DATABASE_URL"];
  if (!testDatabaseUrl || testDatabaseUrl.trim().length === 0) {
    throw new Error("Test isolation failed: TEST_DATABASE_URL is required");
  }

  let testDbName: string;
  try {
    testDbName = parseDbName(testDatabaseUrl);
  } catch {
    throw new Error("Test isolation failed: TEST_DATABASE_URL is not a valid URL");
  }

  if (!testDbName.endsWith("_test")) {
    throw new Error(
      `Test isolation failed: TEST_DATABASE_URL database "${testDbName}" must end with "_test"`,
    );
  }

  const forbiddenDbVars = [
    "DATABASE_URL",
    "PROD_DATABASE_URL",
    "PRODUCTION_DATABASE_URL",
  ] as const;

  for (const key of forbiddenDbVars) {
    const val = source[key];
    if (!val) continue;
    if (val === testDatabaseUrl) {
      throw new Error(
        `Test isolation failed: TEST_DATABASE_URL must differ from ${key}`,
      );
    }
    try {
      const otherUrl = new URL(val);
      const testUrl = new URL(testDatabaseUrl);
      const otherId = `${otherUrl.hostname.toLowerCase()}:${otherUrl.port || "5432"}/${parseDbName(val)}`;
      const testId = `${testUrl.hostname.toLowerCase()}:${testUrl.port || "5432"}/${testDbName}`;
      if (otherId === testId) {
        throw new Error(
          `Test isolation failed: TEST_DATABASE_URL targets the same database as ${key}`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Test isolation failed:")) {
        throw err;
      }
    }
  }

  const testRedisUrl = source["TEST_REDIS_URL"];
  if (!testRedisUrl || testRedisUrl.trim().length === 0) {
    throw new Error("Test isolation failed: TEST_REDIS_URL is required");
  }

  let testRedisId: string;
  try {
    testRedisId = normalizeRedisIdentity(testRedisUrl);
  } catch {
    throw new Error("Test isolation failed: TEST_REDIS_URL is not a valid URL");
  }

  const devRedisUrl = source["REDIS_URL"];
  if (devRedisUrl) {
    try {
      const devRedisId = normalizeRedisIdentity(devRedisUrl);
      if (devRedisId === testRedisId) {
        throw new Error(
          `Test isolation failed: TEST_REDIS_URL (${testRedisId}) must be isolated from REDIS_URL (${devRedisId})`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Test isolation failed:")) {
        throw err;
      }
    }
  }

  return { testDatabaseUrl, testRedisUrl };
}
