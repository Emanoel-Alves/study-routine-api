import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LocalRagClient, LocalRagError } from "../src/local-rag-client.ts";

describe("local RAG client", () => {
  it("sends the secret only as a worker header and parses successful results", async () => {
    let capturedHeaders: Headers | undefined;
    const client = new LocalRagClient(
      {
        url: "https://worker.example",
        secret: "local-rag-test-secret-that-is-at-least-32-bytes",
      },
      async (_input, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ indexedChunks: 3 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const result = await client.request<{ indexedChunks: number }>("/index", {
      documents: [],
    });

    assert.equal(result.indexedChunks, 3);
    assert.equal(
      capturedHeaders?.get("x-api-key"),
      "local-rag-test-secret-that-is-at-least-32-bytes",
    );
    assert.equal(capturedHeaders?.has("authorization"), false);
  });

  it("supports longer timeouts without changing the default", async () => {
    const timeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (milliseconds) => {
      timeouts.push(milliseconds);
      return originalTimeout(milliseconds);
    };
    const client = new LocalRagClient(
      {
        url: "https://worker.example",
        secret: "local-rag-test-secret-that-is-at-least-32-bytes",
      },
      async () =>
        new Response(JSON.stringify({ answer: "Resposta" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    try {
      await client.request("/chat", {}, 660_000);
      await client.request("/index", {});
    } finally {
      AbortSignal.timeout = originalTimeout;
    }

    assert.deepEqual(timeouts, [660_000, 180_000]);
  });

  it("streams worker events after the response is accepted", async () => {
    let capturedHeaders: Headers | undefined;
    const client = new LocalRagClient(
      {
        url: "https://worker.example",
        secret: "local-rag-test-secret-that-is-at-least-32-bytes",
      },
      async (_input, init) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          [
            JSON.stringify({ type: "progress", estimatedOutputTokens: 9 }),
            JSON.stringify({ type: "result" }),
          ].join("\n"),
          { status: 200 },
        );
      },
    );
    const events: unknown[] = [];
    let opened = false;

    await client.stream(
      "/generate/stream",
      {},
      () => {
        opened = true;
      },
      (event) => events.push(event),
    );

    assert.equal(opened, true);
    assert.deepEqual(events, [
      { type: "progress", estimatedOutputTokens: 9 },
      { type: "result" },
    ]);
    assert.equal(
      capturedHeaders?.get("x-api-key"),
      "local-rag-test-secret-that-is-at-least-32-bytes",
    );
  });

  it("requires HTTPS for non-local worker URLs", async () => {
    const client = new LocalRagClient({
      url: "http://worker.example",
      secret: "local-rag-test-secret-that-is-at-least-32-bytes",
    });

    await assert.rejects(
      client.request("/chat", {}),
      (error: unknown) =>
        error instanceof LocalRagError && error.statusCode === 503,
    );
  });

  it("reports an unconfigured or offline worker explicitly", async () => {
    const unconfigured = new LocalRagClient({});
    await assert.rejects(
      unconfigured.request("/chat", {}),
      /não está configurado/,
    );

    const offline = new LocalRagClient(
      {
        url: "https://worker.example",
        secret: "local-rag-test-secret-that-is-at-least-32-bytes",
      },
      async () => {
        throw new Error("network unavailable");
      },
    );
    await assert.rejects(
      offline.request("/chat", {}),
      (error: unknown) =>
        error instanceof LocalRagError && error.statusCode === 503,
    );
  });
});
