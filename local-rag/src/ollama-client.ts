import type {
  ChatResult,
  ChatStreamResult,
  OllamaClient,
  OllamaFormat,
  TokenUsage,
} from "./types.ts";

interface OllamaOptions {
  baseUrl: string;
  embedModel: string;
  chatModel: string;
}

const chatTimeoutMs = 600_000;

export class OllamaHttpClient implements OllamaClient {
  private readonly options: OllamaOptions;
  private readonly fetcher: typeof fetch;

  constructor(options: OllamaOptions, fetcher: typeof fetch = fetch) {
    this.options = options;
    this.fetcher = fetcher;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    const response = await this.fetcher(
      new URL("/api/embed", this.options.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: this.options.embedModel, input: texts }),
        signal: AbortSignal.timeout(120_000),
      },
    );
    const result = await readResponse(response, "embeddings");
    if (
      typeof result !== "object" ||
      result === null ||
      !("embeddings" in result) ||
      !Array.isArray(result.embeddings) ||
      result.embeddings.length !== texts.length ||
      result.embeddings.some(
        (vector: unknown) =>
          !Array.isArray(vector) ||
          vector.length === 0 ||
          vector.some(
            (value: unknown) =>
              typeof value !== "number" || !Number.isFinite(value),
          ),
      )
    ) {
      throw new Error("Ollama retornou embeddings inválidos.");
    }
    return result.embeddings as number[][];
  }

  async chat(
    messages: { role: "system" | "user"; content: string }[],
    format?: "json",
  ): Promise<ChatResult> {
    const response = await this.fetcher(
      new URL("/api/chat", this.options.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.options.chatModel,
          messages,
          stream: false,
          ...(format ? { format } : {}),
        }),
        signal: AbortSignal.timeout(chatTimeoutMs),
      },
    );
    const result = await readResponse(response, "uma resposta");
    if (
      typeof result !== "object" ||
      result === null ||
      !("message" in result) ||
      typeof result.message !== "object" ||
      result.message === null ||
      !("content" in result.message) ||
      typeof result.message.content !== "string"
    ) {
      throw new Error("Ollama retornou uma resposta inválida.");
    }
    return { content: result.message.content, model: this.options.chatModel };
  }

  async chatStream(
    messages: { role: "system" | "user"; content: string }[],
    format: OllamaFormat,
    onProgress?: (generatedCharacters: number) => void,
  ): Promise<ChatStreamResult> {
    const response = await this.fetcher(
      new URL("/api/chat", this.options.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.options.chatModel,
          messages,
          stream: true,
          format,
          think: false,
          options: {
            temperature: 0.6,
            top_p: 0.95,
            repeat_last_n: 128,
            repeat_penalty: 1.1,
            num_predict: 1024,
          },
        }),
        signal: AbortSignal.timeout(chatTimeoutMs),
      },
    );
    if (!response.ok) {
      await readResponse(response, "uma resposta");
      throw new Error("Ollama retornou uma resposta inválida.");
    }
    if (!response.body) {
      throw new Error("Ollama não iniciou a transmissão da resposta.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let generatedCharacters = 0;
    let usage: TokenUsage | undefined;

    const processLine = (line: string): void => {
      if (!line.trim()) return;

      let chunk: unknown;
      try {
        chunk = JSON.parse(line);
      } catch {
        throw new Error("Ollama transmitiu um trecho JSON inválido.");
      }
      if (typeof chunk !== "object" || chunk === null) {
        throw new Error("Ollama transmitiu um trecho inválido.");
      }
      if ("error" in chunk && typeof chunk.error === "string") {
        throw new Error(`Ollama não gerou uma resposta: ${chunk.error}`);
      }

      if (
        "message" in chunk &&
        typeof chunk.message === "object" &&
        chunk.message !== null
      ) {
        let chunkCharacters = 0;
        if (
          "content" in chunk.message &&
          typeof chunk.message.content === "string"
        ) {
          content += chunk.message.content;
          generatedCharacters += chunk.message.content.length;
          chunkCharacters += chunk.message.content.length;
        }
        if (
          "thinking" in chunk.message &&
          typeof chunk.message.thinking === "string"
        ) {
          generatedCharacters += chunk.message.thinking.length;
          chunkCharacters += chunk.message.thinking.length;
        }
        if (chunkCharacters > 0) onProgress?.(generatedCharacters);
      }

      if ("done" in chunk && chunk.done === true) {
        if (
          !("prompt_eval_count" in chunk) ||
          !Number.isInteger(chunk.prompt_eval_count) ||
          !("eval_count" in chunk) ||
          !Number.isInteger(chunk.eval_count)
        ) {
          throw new Error("Ollama não retornou a contagem exata de tokens.");
        }
        const promptTokens = chunk.prompt_eval_count as number;
        const outputTokens = chunk.eval_count as number;
        if (promptTokens < 0 || outputTokens < 0) {
          throw new Error("Ollama retornou uma contagem de tokens inválida.");
        }
        usage = {
          promptTokens,
          outputTokens,
          totalTokens: promptTokens + outputTokens,
        };
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      processLine(buffer);
    } finally {
      reader.releaseLock();
    }

    if (!usage) {
      throw new Error("Ollama encerrou a transmissão sem informar os tokens.");
    }
    return { content, usage, model: this.options.chatModel };
  }
}

async function readResponse(
  response: Response,
  operation: "embeddings" | "uma resposta",
): Promise<unknown> {
  const body = await response.text();
  let result: unknown = null;
  if (body) {
    try {
      result = JSON.parse(body);
    } catch {
      if (response.ok) {
        throw new Error("Ollama retornou uma resposta inválida.");
      }
      result = body;
    }
  }

  if (!response.ok) {
    const detail =
      typeof result === "object" &&
      result !== null &&
      "error" in result &&
      typeof result.error === "string"
        ? result.error
        : typeof result === "string"
          ? result
          : "";
    const conciseDetail = detail.replace(/\s+/g, " ").trim().slice(0, 300);
    throw new Error(
      `Ollama não gerou ${operation} (HTTP ${response.status})${
        conciseDetail ? `: ${conciseDetail}` : "."
      }`,
    );
  }

  return result;
}
