export type LlmRole = "system" | "user" | "assistant";
export type LlmReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface LlmCompleteRequest {
  messages: LlmMessage[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  responseFormat?: "text" | "json_object";
  reasoningEffort?: LlmReasoningEffort;
}

export interface LlmCompleteResult {
  text: string;
  model: string;
}

/**
 * Reusable vendor-agnostic LLM client interface shared by moderation,
 * ball commentary, and Ask the Match.
 */
export interface LlmClient {
  readonly name: string;
  readonly model: string;
  complete(request: LlmCompleteRequest): Promise<LlmCompleteResult>;
  close?(): Promise<void>;
}

export class LlmProviderError extends Error {
  public readonly code:
    | "TIMEOUT"
    | "HTTP_ERROR"
    | "MALFORMED_RESPONSE"
    | "NETWORK_ERROR"
    | "UNCONFIGURED";
  public readonly statusCode?: number;
  public readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    code: LlmProviderError["code"],
    statusCode?: number,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "LlmProviderError";
    this.code = code;
    this.statusCode = statusCode;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Parses an HTTP Retry-After header supporting both delta-seconds and HTTP-date
 * formats (RFC 9110). Returns undefined for missing, invalid, or past dates.
 */
export function parseRetryAfterSeconds(
  rawHeader: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (typeof rawHeader !== "string") return undefined;
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) return undefined;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : undefined;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return undefined;
  const deltaSeconds = Math.ceil((parsedMs - nowMs) / 1000);
  return deltaSeconds > 0 ? deltaSeconds : undefined;
}

export interface OpenAiCompatibleLlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** Optional OpenAI-compatible reasoning_effort (omitted unless explicitly set). */
  reasoningEffort?: LlmReasoningEffort;
  fetchImpl?: typeof fetch;
}

/**
 * Zero-dependency OpenAI-compatible `/chat/completions` client using standard
 * `fetch` + `AbortController`. Works with OpenAI, Gemini OpenAI-compat, Groq,
 * OpenRouter, Ollama, and custom endpoints purely via environment variables.
 * Never logs credentials or prompt contents.
 */
export function createOpenAiCompatibleLlmClient(
  config: OpenAiCompatibleLlmConfig,
): LlmClient {
  const parsedUrl = new URL(config.baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("LLM_BASE_URL must use http or https");
  }
  if (!config.apiKey || config.apiKey.trim().length === 0) {
    throw new Error("LLM_API_KEY must be non-empty");
  }
  if (!config.model || config.model.trim().length === 0) {
    throw new Error("LLM_MODEL must be non-empty");
  }

  const endpoint = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const fetchFn = config.fetchImpl ?? fetch;
  const inFlight = new Set<AbortController>();

  return {
    name: "openai-compatible",
    model: config.model,

    async complete(request: LlmCompleteRequest): Promise<LlmCompleteResult> {
      const controller = new AbortController();
      inFlight.add(controller);

      const timeoutMs = request.timeoutMs ?? config.timeoutMs;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      try {
        const body: Record<string, unknown> = {
          model: config.model,
          messages: request.messages,
          temperature: request.temperature ?? 0,
          max_tokens: request.maxTokens ?? 256,
        };
        if (request.responseFormat === "json_object") {
          body["response_format"] = { type: "json_object" };
        }
        const reasoningEffort = request.reasoningEffort ?? config.reasoningEffort;
        if (reasoningEffort !== undefined) {
          body["reasoning_effort"] = reasoningEffort;
        }

        const response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (!response.ok) {
          const retryAfterSeconds =
            response.status === 429
              ? parseRetryAfterSeconds(response.headers.get("retry-after"))
              : undefined;
          throw new LlmProviderError(
            `LLM provider returned HTTP ${response.status}`,
            "HTTP_ERROR",
            response.status,
            retryAfterSeconds,
          );
        }

        let json: unknown;
        try {
          json = await response.json();
        } catch {
          throw new LlmProviderError(
            "LLM provider returned invalid JSON",
            "MALFORMED_RESPONSE",
          );
        }

        const maybeObj = json as {
          choices?: Array<{ message?: { content?: unknown } }>;
          model?: unknown;
        } | null;

        const content = maybeObj?.choices?.[0]?.message?.content;
        if (typeof content !== "string" || content.trim().length === 0) {
          throw new LlmProviderError(
            "LLM provider response missing message content",
            "MALFORMED_RESPONSE",
          );
        }

        return {
          text: content.trim(),
          model: typeof maybeObj?.model === "string" ? maybeObj.model : config.model,
        };
      } catch (err) {
        if (err instanceof LlmProviderError) {
          throw err;
        }
        if (timedOut) {
          throw new LlmProviderError("LLM provider request timed out", "TIMEOUT");
        }
        throw new LlmProviderError("LLM provider network error", "NETWORK_ERROR");
      } finally {
        clearTimeout(timer);
        inFlight.delete(controller);
      }
    },

    async close(): Promise<void> {
      for (const controller of inFlight) {
        controller.abort();
      }
      inFlight.clear();
    },
  };
}
