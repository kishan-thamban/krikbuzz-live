import { describe, expect, it, vi } from "vitest";
import {
  createOpenAiCompatibleLlmClient,
  LlmProviderError,
  parseRetryAfterSeconds,
} from "./llm.js";

describe("createOpenAiCompatibleLlmClient", () => {
  it("calls configurable endpoint with bearer token and parses message content", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "test-model-v1",
          choices: [{ message: { content: "  Four through cover!  " } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1/",
      apiKey: "sk-test-secret-never-log",
      model: "configured-model",
      timeoutMs: 2000,
      fetchImpl: fetchMock,
    });

    const result = await client.complete({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "usr" },
      ],
      responseFormat: "json_object",
      maxTokens: 100,
      temperature: 0,
    });

    expect(result).toEqual({ text: "Four through cover!", model: "test-model-v1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://llm.example.com/v1/chat/completions");
    const headers = init?.headers as Record<string, string> | undefined;
    expect(headers?.["Authorization"]).toBe("Bearer sk-test-secret-never-log");
    const parsedBody = JSON.parse(String(init?.body));
    expect(parsedBody.model).toBe("configured-model");
    expect(parsedBody.response_format).toEqual({ type: "json_object" });
  });

  it("aborts on timeout and never leaks API key in error messages", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );

    const client = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "super-secret-api-key",
      model: "test-model",
      timeoutMs: 50,
      fetchImpl: fetchMock,
    });

    try {
      await client.complete({ messages: [{ role: "user", content: "hi" }] });
      expect.unreachable("Should have thrown TIMEOUT");
    } catch (err) {
      expect(err).toBeInstanceOf(LlmProviderError);
      expect((err as LlmProviderError).code).toBe("TIMEOUT");
      expect((err as Error).message).not.toContain("super-secret-api-key");
    }
  });

  it("handles HTTP errors and malformed responses safely", async () => {
    const httpErrFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Internal error", { status: 500 }),
    );
    const c1 = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "sk-key",
      model: "m",
      timeoutMs: 1000,
      fetchImpl: httpErrFetch,
    });
    await expect(
      c1.complete({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "HTTP_ERROR", statusCode: 500 });

    const malformedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    );
    const c2 = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "sk-key",
      model: "m",
      timeoutMs: 1000,
      fetchImpl: malformedFetch,
    });
    await expect(
      c2.complete({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ code: "MALFORMED_RESPONSE" });

    expect(() =>
      createOpenAiCompatibleLlmClient({
        baseUrl: "ftp://invalid",
        apiKey: "sk-key",
        model: "m",
        timeoutMs: 1000,
      }),
    ).toThrow(/http or https/);
  });

  it("parses Retry-After numeric seconds and HTTP-date formats on HTTP 429", async () => {
    const fixedNow = Date.parse("2026-12-24T16:00:00.000Z");
    expect(parseRetryAfterSeconds("42", fixedNow)).toBe(42);
    expect(parseRetryAfterSeconds(" 0 ", fixedNow)).toBe(0);
    expect(parseRetryAfterSeconds("Thu, 24 Dec 2026 16:01:15 GMT", fixedNow)).toBe(75);
    expect(parseRetryAfterSeconds("Thu, 24 Dec 2026 15:59:00 GMT", fixedNow)).toBeUndefined();
    expect(parseRetryAfterSeconds("not-a-date", fixedNow)).toBeUndefined();
    expect(parseRetryAfterSeconds("-5", fixedNow)).toBeUndefined();
    expect(parseRetryAfterSeconds(null, fixedNow)).toBeUndefined();

    // Numeric Retry-After via HTTP 429 response
    const numFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "12" },
      }),
    );
    const numClient = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "sk-secret",
      model: "m",
      timeoutMs: 1000,
      fetchImpl: numFetch,
    });
    await expect(
      numClient.complete({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({
      code: "HTTP_ERROR",
      statusCode: 429,
      retryAfterSeconds: 12,
    });

    // HTTP-date Retry-After via HTTP 429 response
    const futureDate = new Date(Date.now() + 30_000).toUTCString();
    const dateFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": futureDate },
      }),
    );
    const dateClient = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "sk-secret",
      model: "m",
      timeoutMs: 1000,
      fetchImpl: dateFetch,
    });
    try {
      await dateClient.complete({ messages: [{ role: "user", content: "hi" }] });
      expect.unreachable("Should have thrown 429");
    } catch (err) {
      expect(err).toBeInstanceOf(LlmProviderError);
      const llmErr = err as LlmProviderError;
      expect(llmErr.statusCode).toBe(429);
      expect(llmErr.retryAfterSeconds).toBeGreaterThanOrEqual(28);
      expect(llmErr.retryAfterSeconds).toBeLessThanOrEqual(32);
    }

    // Missing / invalid Retry-After leaves retryAfterSeconds undefined
    const invalidFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Too many requests", {
        status: 429,
        headers: { "Retry-After": "bogus" },
      }),
    );
    const invalidClient = createOpenAiCompatibleLlmClient({
      baseUrl: "https://llm.example.com/v1",
      apiKey: "sk-secret",
      model: "m",
      timeoutMs: 1000,
      fetchImpl: invalidFetch,
    });
    try {
      await invalidClient.complete({ messages: [{ role: "user", content: "hi" }] });
      expect.unreachable("Should have thrown 429");
    } catch (err) {
      const llmErr = err as LlmProviderError;
      expect(llmErr.statusCode).toBe(429);
      expect(llmErr.retryAfterSeconds).toBeUndefined();
      expect(llmErr.message).not.toContain("sk-secret");
    }
  });

  it("sends reasoning_effort only when configured and strips any internal reasoning fields", async () => {
    const captureFetch = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            model: "gemini-3.1-flash-lite",
            choices: [
              {
                message: {
                  content: "India are 17/1.",
                  reasoning_content: "internal secret thought summary",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    // 1) Configured reasoningEffort -> included in request body; reasoning_content ignored
    const geminiClient = createOpenAiCompatibleLlmClient({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "gemini-secret-never-logged",
      model: "gemini-3.1-flash-lite",
      timeoutMs: 2000,
      reasoningEffort: "minimal",
      fetchImpl: captureFetch,
    });
    const r1 = await geminiClient.complete({
      messages: [{ role: "user", content: "Score?" }],
    });
    expect(r1).toEqual({ text: "India are 17/1.", model: "gemini-3.1-flash-lite" });
    expect("reasoning_content" in r1).toBe(false);
    const [url1, init1] = captureFetch.mock.calls[0]!;
    expect(url1).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    );
    const body1 = JSON.parse(String(init1?.body));
    expect(body1.reasoning_effort).toBe("minimal");
    expect(JSON.stringify(r1)).not.toContain("internal secret thought summary");
    expect(JSON.stringify(r1)).not.toContain("gemini-secret-never-logged");

    // 2) Unset reasoningEffort -> key completely omitted (preserves other OpenAI-compat providers)
    const defaultClient = createOpenAiCompatibleLlmClient({
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "groq-secret-never-logged",
      model: "llama-3.1-8b-instant",
      timeoutMs: 2000,
      fetchImpl: captureFetch,
    });
    await defaultClient.complete({
      messages: [{ role: "user", content: "Score?" }],
    });
    const [, init2] = captureFetch.mock.calls[1]!;
    const body2 = JSON.parse(String(init2?.body));
    expect("reasoning_effort" in body2).toBe(false);
  });
});
