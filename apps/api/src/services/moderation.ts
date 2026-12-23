import type { AppEnv } from "../lib/env.js";

export type ModerationDecision =
  | { status: "allowed" }
  | { status: "blocked"; reason: string }
  | { status: "unavailable"; reason: string };

/**
 * Vendor-agnostic chat moderation abstraction.
 * Phase 5 wires a real LLM adapter (e.g. Gemini / OpenAI) into this interface
 * without changing the chat route or persistence logic.
 */
export interface ModerationProvider {
  readonly name: string;
  moderate(text: string): Promise<ModerationDecision>;
}

/**
 * Safe default when no real moderation LLM credentials are configured.
 * Fails closed (`unavailable` -> HTTP 503) so unmoderated content is never
 * silently persisted or broadcast.
 */
export class UnconfiguredModerationProvider implements ModerationProvider {
  public readonly name = "unconfigured";

  async moderate(_text: string): Promise<ModerationDecision> {
    return {
      status: "unavailable",
      reason:
        "Moderation provider is not configured (set MODERATION_PROVIDER and provider API key in Phase 5).",
    };
  }
}

export function createModerationProvider(
  env: Pick<AppEnv, "moderationProvider">,
): ModerationProvider {
  // Real LLM adapters will be plugged in here during Phase 5 once provider
  // credentials are configured in the environment.
  if (env.moderationProvider === "unconfigured") {
    return new UnconfiguredModerationProvider();
  }
  return new UnconfiguredModerationProvider();
}

/**
 * Executes moderation with a strict timeout and fail-closed error handling.
 * Any thrown error or timeout resolves to `{ status: "unavailable" }`.
 */
export async function runModerationSafely(
  provider: ModerationProvider,
  text: string,
  timeoutMs: number,
): Promise<ModerationDecision> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<ModerationDecision>((resolve) => {
      timer = setTimeout(() => {
        resolve({
          status: "unavailable",
          reason: "Moderation provider timed out",
        });
      }, timeoutMs);
    });

    const decision = await Promise.race([
      provider.moderate(text),
      timeoutPromise,
    ]);

    if (
      decision.status !== "allowed" &&
      decision.status !== "blocked" &&
      decision.status !== "unavailable"
    ) {
      return {
        status: "unavailable",
        reason: "Moderation provider returned an invalid decision",
      };
    }

    return decision;
  } catch {
    return {
      status: "unavailable",
      reason: "Moderation provider error",
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
