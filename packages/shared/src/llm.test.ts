import { describe, expect, it, vi } from "vitest";
import { createOpenAiCompatibleLlmClient, LlmProviderError } from "./llm.js";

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
});
