import argon2 from "argon2";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19456, // 19 MiB (OWASP recommended baseline)
  timeCost: 2,
  parallelism: 1,
} as const;

let dummyHashPromise: Promise<string> | null = null;

function getDummyHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = argon2.hash(
      "krikbuzz-timing-equalization-dummy",
      ARGON2_OPTIONS,
    );
  }
  return dummyHashPromise;
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(
  passwordHash: string,
  plainPassword: string,
): Promise<boolean> {
  try {
    return await argon2.verify(passwordHash, plainPassword);
  } catch {
    return false;
  }
}

/**
 * Verifies a password against a cached dummy Argon2id hash when a login email
 * does not exist, equalizing response timing to reduce account enumeration.
 */
export async function verifyDummyPassword(plainPassword: string): Promise<void> {
  const dummyHash = await getDummyHash();
  await verifyPassword(dummyHash, plainPassword);
}
