import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GeminiHttpClient, GeminiRagClient } from "../src/gemini-client.ts";
import type { OllamaClient } from "../src/types.ts";

describe("GeminiHttpClient", () => {
  it("sends chat requests using the configured model and keeps the key in a header", async () => {
    let requestUrl = "";
    let requestHeaders: Headers | undefined;
    let requestBody: Record<string, unknown> | undefined;
    const client = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async (input, init) => {
        requestUrl = String(input);
        requestHeaders = new Headers(init?.headers);
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          candidates: [{ content: { parts: [{ text: "Resposta Gemini" }] } }],
        });
      },
    );

    const answer = await client.chat([
      { role: "system", content: "Use somente o contexto." },
      { role: "user", content: "Pergunta e contexto" },
    ]);

    assert.equal(answer.content, "Resposta Gemini");
    assert.equal(answer.model, "gemini-3.8-flash");
    assert.match(requestUrl, /models\/gemini-3\.8-flash:generateContent$/);
    assert.doesNotMatch(requestUrl, /test-gemini-secret/);
    assert.equal(requestHeaders?.get("x-goog-api-key"), "test-gemini-secret");
    assert.deepEqual(requestBody?.systemInstruction, {
      parts: [{ text: "Use somente o contexto." }],
    });
    assert.deepEqual(requestBody?.contents, [
      { role: "user", parts: [{ text: "Pergunta e contexto" }] },
    ]);
  });

  it("streams structured output and reports Gemini's exact token usage", async () => {
    let requestUrl = "";
    let requestBody: Record<string, unknown> | undefined;
    const client = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async (input, init) => {
        requestUrl = String(input);
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          [
            `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"cards":' }] } }] })}\n\n`,
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: "[]}" }] } }],
              usageMetadata: {
                promptTokenCount: 48,
                candidatesTokenCount: 9,
                thoughtsTokenCount: 8,
                totalTokenCount: 65,
              },
            })}\n\n`,
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    );
    const progress: number[] = [];
    const result = await client.chatStream(
      [{ role: "user", content: "Gere flashcards." }],
      {
        type: "object",
        additionalProperties: false,
        properties: {
          cards: {
            type: "array",
            items: {
              type: "object",
              properties: { question: { type: "string" } },
              required: ["question"],
            },
          },
        },
        required: ["cards"],
      },
      (characters) => progress.push(characters),
    );

    assert.equal(result.content, '{"cards":[]}');
    assert.equal(result.model, "gemini-3.8-flash");
    assert.deepEqual(result.usage, {
      promptTokens: 48,
      outputTokens: 17,
      totalTokens: 65,
    });
    assert.deepEqual(progress, [9, 12]);
    assert.match(requestUrl, /models\/gemini-3\.8-flash:streamGenerateContent/);
    assert.match(requestUrl, /alt=sse/);
    assert.deepEqual(requestBody?.generationConfig, {
      temperature: 0.6,
      maxOutputTokens: 2048,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "low" },
      responseSchema: {
        type: "OBJECT",
        properties: {
          cards: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { question: { type: "STRING" } },
              required: ["question"],
            },
          },
        },
        required: ["cards"],
      },
    });
  });

  it("includes Google's diagnostic when a request fails", async () => {
    const client = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async () =>
        Response.json(
          { error: { message: "API key not valid" } },
          { status: 400 },
        ),
    );

    await assert.rejects(
      client.chat([{ role: "user", content: "Pergunta" }]),
      /Gemini retornou HTTP 400: API key not valid/,
    );
  });

  it("retries a temporary 503 response and recovers when Gemini is available", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const client = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async () => {
        attempts += 1;
        if (attempts === 1) {
          return Response.json(
            { error: { message: "high demand" } },
            { status: 503 },
          );
        }
        return Response.json({
          candidates: [{ content: { parts: [{ text: "Resposta Gemini" }] } }],
        });
      },
      async (milliseconds) => {
        delays.push(milliseconds);
      },
    );

    const answer = await client.chat([{ role: "user", content: "Pergunta" }]);

    assert.equal(answer.content, "Resposta Gemini");
    assert.equal(answer.model, "gemini-3.8-flash");
    assert.equal(attempts, 2);
    assert.deepEqual(delays, [1_000]);
  });

  it("surfaces the final 503 diagnostic after exhausting retries", async () => {
    let attempts = 0;
    const client = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async () => {
        attempts += 1;
        return Response.json(
          { error: { message: "high demand" } },
          { status: 503 },
        );
      },
      async () => undefined,
    );

    await assert.rejects(
      client.chat([{ role: "user", content: "Pergunta" }]),
      /Gemini retornou HTTP 503: high demand/,
    );
    assert.equal(attempts, 3);
  });

  it("keeps embeddings on the supplied local client", async () => {
    const calls: string[][] = [];
    const localClient: OllamaClient = {
      embedMany: async (texts) => {
        calls.push(texts);
        return texts.map(() => [0.2, 0.8]);
      },
      chat: async () => ({
        content: "Resposta Ollama",
        model: "qwen3:8b",
      }),
      chatStream: async () => ({
        content: '{"cards":[]}',
        usage: { promptTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: "qwen3:8b",
      }),
    };
    const generator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async () =>
        Response.json({
          candidates: [{ content: { parts: [{ text: "Resposta" }] } }],
        }),
    );
    const client = new GeminiRagClient(localClient, generator, localClient);

    assert.deepEqual(await client.embedMany(["trecho"]), [[0.2, 0.8]]);
    assert.deepEqual(calls, [["trecho"]]);
    assert.deepEqual(
      await client.chat([{ role: "user", content: "Pergunta" }]),
      {
        content: "Resposta",
        model: "gemini-3.8-flash",
      },
    );
  });

  it("falls back to Ollama when the Gemini fallback model is unavailable", async () => {
    const warnings: string[] = [];
    const localClient: OllamaClient = {
      embedMany: async () => [[0.2, 0.8]],
      chat: async () => ({ content: "Resposta local", model: "qwen3:8b" }),
      chatStream: async () => ({
        content: '{"cards":[{"question":"Q","answer":"A"}]}',
        usage: { promptTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: "qwen3:8b",
      }),
    };
    const generator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.8-flash" },
      async () =>
        Response.json({ error: { message: "high demand" } }, { status: 503 }),
      async () => undefined,
    );
    const fallbackGenerator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.5-flash-lite" },
      async () =>
        Response.json(
          {
            error: {
              message:
                "This model models/gemini-3.5-flash-lite is no longer available.",
            },
          },
          { status: 404 },
        ),
    );
    const client = new GeminiRagClient(
      localClient,
      generator,
      localClient,
      fallbackGenerator,
      (message) => warnings.push(message),
    );

    const answer = await client.chat([{ role: "user", content: "Pergunta" }]);
    const generated = await client.chatStream(
      [{ role: "user", content: "Gere flashcards." }],
      "json",
    );

    assert.equal(answer.content, "Resposta local");
    assert.equal(answer.model, "qwen3:8b");
    assert.equal(generated.model, "qwen3:8b");
    assert.equal(generated.usage.totalTokens, 15);
    assert.equal(warnings.length, 4);
  });

  it("tries the configured Gemini fallback model before Ollama", async () => {
    let localCalls = 0;
    const localClient: OllamaClient = {
      embedMany: async () => [[0.2, 0.8]],
      chat: async () => {
        localCalls += 1;
        return { content: "Resposta local", model: "qwen3:8b" };
      },
      chatStream: async () => {
        localCalls += 1;
        return {
          content: "{}",
          usage: { promptTokens: 10, outputTokens: 5, totalTokens: 15 },
          model: "qwen3:8b",
        };
      },
    };
    const primaryGenerator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.6-flash" },
      async () =>
        Response.json(
          { error: { message: "model not found" } },
          { status: 404 },
        ),
    );
    const fallbackGenerator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.5-flash-lite" },
      async (input) => {
        if (String(input).includes("streamGenerateContent")) {
          const event = {
            candidates: [{ content: { parts: [{ text: '{"cards":[]}' }] } }],
            usageMetadata: {
              promptTokenCount: 2,
              candidatesTokenCount: 3,
              thoughtsTokenCount: 0,
              totalTokenCount: 5,
            },
          };
          return new Response(`data: ${JSON.stringify(event)}\n\n`, {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({
          candidates: [{ content: { parts: [{ text: "Resposta Gemini" }] } }],
        });
      },
    );
    const client = new GeminiRagClient(
      localClient,
      primaryGenerator,
      localClient,
      fallbackGenerator,
    );

    const answer = await client.chat([{ role: "user", content: "Pergunta" }]);
    const generated = await client.chatStream(
      [{ role: "user", content: "Gere flashcards." }],
      "json",
    );

    assert.deepEqual(answer, {
      content: "Resposta Gemini",
      model: "gemini-3.5-flash-lite",
    });
    assert.deepEqual(generated, {
      content: '{"cards":[]}',
      usage: { promptTokens: 2, outputTokens: 3, totalTokens: 5 },
      model: "gemini-3.5-flash-lite",
    });
    assert.equal(localCalls, 0);
  });

  it("does not use fallbacks for Gemini authentication errors", async () => {
    let localChatCalls = 0;
    const localClient: OllamaClient = {
      embedMany: async () => [[0.2, 0.8]],
      chat: async () => {
        localChatCalls += 1;
        return { content: "Resposta local", model: "qwen3:8b" };
      },
      chatStream: async () => ({
        content: "{}",
        usage: { promptTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: "qwen3:8b",
      }),
    };
    const generator = new GeminiHttpClient(
      { apiKey: "test-gemini-secret", model: "gemini-3.6-flash" },
      async () =>
        Response.json(
          { error: { message: "API key not valid" } },
          { status: 400 },
        ),
    );
    const client = new GeminiRagClient(localClient, generator, localClient);

    await assert.rejects(
      client.chat([{ role: "user", content: "Pergunta" }]),
      /Gemini retornou HTTP 400: API key not valid/,
    );
    assert.equal(localChatCalls, 0);
  });
});
