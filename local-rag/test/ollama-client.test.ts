import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OllamaHttpClient } from "../src/ollama-client.ts";

function createClient(
  response: Response,
  onRequest?: (init: RequestInit | undefined) => void,
): OllamaHttpClient {
  return new OllamaHttpClient(
    {
      baseUrl: "http://127.0.0.1:11434",
      embedModel: "nomic-embed-text",
      chatModel: "llama3.1",
    },
    async (...args) => {
      onRequest?.(args[1]);
      return response;
    },
  );
}

describe("OllamaHttpClient", () => {
  it("includes Ollama's diagnostic when chat returns an HTTP error", async () => {
    const client = createClient(
      Response.json(
        { error: "model requires more system memory than is available" },
        { status: 500 },
      ),
    );

    await assert.rejects(
      client.chat([{ role: "user", content: "Crie um mapa" }], "json"),
      /HTTP 500\): model requires more system memory than is available/,
    );
  });

  it("continues to parse successful chat responses", async () => {
    const client = createClient(
      Response.json({
        message: { content: '{"root":{"name":"COBIT","children":[]}}' },
      }),
    );

    const result = await client.chat(
      [{ role: "user", content: "Crie um mapa" }],
      "json",
    );
    assert.equal(result.content, '{"root":{"name":"COBIT","children":[]}}');
    assert.equal(result.model, "llama3.1");
  });

  it("allows local chat generation up to ten minutes", async () => {
    let timeoutMs = 0;
    const originalTimeout = AbortSignal.timeout;
    AbortSignal.timeout = (milliseconds) => {
      timeoutMs = milliseconds;
      return originalTimeout(milliseconds);
    };

    try {
      const client = createClient(
        Response.json({ message: { content: "Resposta" } }),
      );
      await client.chat([{ role: "user", content: "Explique o assunto" }]);
    } finally {
      AbortSignal.timeout = originalTimeout;
    }

    assert.equal(timeoutMs, 600_000);
  });

  it("streams generated content and returns Ollama's exact token usage", async () => {
    const chunks = [
      { message: { content: '{"root":' }, done: false },
      { message: { content: '{"name":"COBIT"}}' }, done: false },
      {
        message: { content: "" },
        done: true,
        prompt_eval_count: 42,
        eval_count: 18,
      },
    ];
    let requestBody: unknown;
    const client = createClient(
      new Response(chunks.map((chunk) => JSON.stringify(chunk)).join("\n")),
      (init) => {
        requestBody = JSON.parse(String(init?.body));
      },
    );
    const progress: number[] = [];
    const format = {
      type: "object",
      properties: { root: { type: "string" } },
      required: ["root"],
    };

    const result = await client.chatStream(
      [{ role: "user", content: "Crie um mapa" }],
      format,
      (generatedCharacters) => progress.push(generatedCharacters),
    );

    assert.equal(result.content, '{"root":{"name":"COBIT"}}');
    assert.equal(result.model, "llama3.1");
    assert.deepEqual(result.usage, {
      promptTokens: 42,
      outputTokens: 18,
      totalTokens: 60,
    });
    assert.deepEqual(progress, [8, 25]);
    assert.ok(isRecord(requestBody));
    assert.deepEqual(requestBody.format, format);
    assert.equal(requestBody.think, false);
    assert.ok(isRecord(requestBody.options));
    assert.ok(
      typeof requestBody.options.repeat_penalty === "number" &&
        requestBody.options.repeat_penalty > 1,
    );
    assert.ok(
      Number.isInteger(requestBody.options.repeat_last_n) &&
        requestBody.options.repeat_last_n > 0,
    );
    assert.ok(
      Number.isInteger(requestBody.options.num_predict) &&
        requestBody.options.num_predict > 0 &&
        requestBody.options.num_predict <= 4096,
    );
  });

  it("includes Ollama's diagnostic when embeddings return an HTTP error", async () => {
    const client = createClient(
      Response.json({ error: "embedding model not found" }, { status: 500 }),
    );

    await assert.rejects(
      client.embedMany(["COBIT"]),
      /HTTP 500\): embedding model not found/,
    );
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
