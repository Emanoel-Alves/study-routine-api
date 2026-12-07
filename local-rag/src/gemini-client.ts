import type {
  ChatResult,
  ChatStreamResult,
  OllamaClient,
  OllamaFormat,
  TokenUsage,
} from "./types.ts";

interface GeminiOptions {
  apiKey: string;
  model: string;
}

type Message = { role: "system" | "user"; content: string };
type GeminiSchema = Record<string, unknown>;

const geminiTimeoutMs = 600_000;
const geminiApiBaseUrl = "https://generativelanguage.googleapis.com/v1beta";
const geminiRetryDelaysMs = [1_000, 2_000] as const;
const schemaKeys = [
  "description",
  "enum",
  "format",
  "nullable",
  "propertyOrdering",
  "required",
] as const;

export class GeminiHttpClient {
  private readonly options: GeminiOptions;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (milliseconds: number) => Promise<void>;

  constructor(
    options: GeminiOptions,
    fetcher: typeof fetch = fetch,
    sleep: (milliseconds: number) => Promise<void> = wait,
  ) {
    this.options = options;
    this.fetcher = fetcher;
    this.sleep = sleep;
  }

  get modelName(): string {
    return this.options.model;
  }

  async chat(messages: Message[], format?: "json"): Promise<ChatResult> {
    const response = await this.request("generateContent", messages, format);
    return { content: await getContent(response), model: this.options.model };
  }

  async chatStream(
    messages: Message[],
    format: OllamaFormat,
    onProgress?: (generatedCharacters: number) => void,
  ): Promise<ChatStreamResult> {
    const response = await this.request(
      "streamGenerateContent",
      messages,
      format,
    );
    if (!response.body) {
      throw new Error("Gemini não iniciou a transmissão da resposta.");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let usage: TokenUsage | undefined;

    const processEvent = (event: string): void => {
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") return;

      let chunk: unknown;
      try {
        chunk = JSON.parse(data);
      } catch {
        throw new Error("Gemini transmitiu um evento JSON inválido.");
      }
      if (isRecord(chunk) && "error" in chunk) {
        throw new Error(getErrorMessage(chunk.error));
      }

      const nextContent = getChunkContent(chunk);
      if (nextContent) {
        content += nextContent;
        onProgress?.(content.length);
      }
      const nextUsage = getUsage(chunk);
      if (nextUsage) usage = nextUsage;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, "\n");
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const event of events) processEvent(event);
      }
      buffer += decoder.decode();
      buffer = buffer.replace(/\r\n/g, "\n");
      if (buffer.trim()) processEvent(buffer);
    } finally {
      reader.releaseLock();
    }

    if (!content.trim()) {
      throw new Error("Gemini não retornou conteúdo para a resposta.");
    }
    if (!usage) {
      throw new Error("Gemini encerrou a transmissão sem informar os tokens.");
    }
    return { content, usage, model: this.options.model };
  }

  private async request(
    method: "generateContent" | "streamGenerateContent",
    messages: Message[],
    format?: OllamaFormat,
  ): Promise<Response> {
    const url = new URL(
      `/v1beta/models/${encodeURIComponent(this.options.model)}:${method}`,
      geminiApiBaseUrl,
    );
    if (method === "streamGenerateContent") {
      url.searchParams.set("alt", "sse");
    }

    const systemMessages = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content);
    const contents = messages
      .filter((message) => message.role === "user")
      .map((message) => ({
        role: "user",
        parts: [{ text: message.content }],
      }));
    const generationConfig: Record<string, unknown> = {
      temperature: 0.6,
      maxOutputTokens: 2048,
    };
    if (format) {
      generationConfig.responseMimeType = "application/json";
      if (format !== "json") {
        generationConfig.responseSchema = toGeminiSchema(format);
      }
      if (this.options.model.startsWith("gemini-3.")) {
        generationConfig.thinkingConfig = { thinkingLevel: "low" };
      }
    }
    const body = JSON.stringify({
      ...(systemMessages.length > 0
        ? {
            systemInstruction: {
              parts: [{ text: systemMessages.join("\n\n") }],
            },
          }
        : {}),
      contents,
      generationConfig,
    });

    for (let attempt = 0; ; attempt += 1) {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.options.apiKey,
        },
        body,
        signal: AbortSignal.timeout(geminiTimeoutMs),
      });
      if (response.ok) return response;

      const retryDelay = geminiRetryDelaysMs[attempt];
      if (response.status !== 503 || retryDelay === undefined) {
        throw await createApiError(response);
      }
      await this.sleep(retryDelay);
    }
  }
}

export class GeminiApiError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "GeminiApiError";
    this.statusCode = statusCode;
  }
}

export class GeminiRagClient implements OllamaClient {
  private readonly embeddings: Pick<OllamaClient, "embedMany">;
  private readonly generator: GeminiHttpClient;
  private readonly fallbackGenerator?: GeminiHttpClient;
  private readonly fallback: Pick<OllamaClient, "chat" | "chatStream">;
  private readonly warn: (message: string, error: unknown) => void;

  constructor(
    embeddings: Pick<OllamaClient, "embedMany">,
    generator: GeminiHttpClient,
    fallback: Pick<OllamaClient, "chat" | "chatStream">,
    fallbackGenerator?: GeminiHttpClient,
    warn: (message: string, error: unknown) => void = (message, error) => {
      console.warn(message, error instanceof Error ? error.message : error);
    },
  ) {
    this.embeddings = embeddings;
    this.generator = generator;
    this.fallback = fallback;
    this.fallbackGenerator = fallbackGenerator;
    this.warn = warn;
  }

  embedMany(texts: string[]): Promise<number[][]> {
    return this.embeddings.embedMany(texts);
  }

  chat(messages: Message[], format?: "json"): Promise<ChatResult> {
    const fallbackGenerator = this.fallbackGenerator;
    return this.withFallback(
      () => this.generator.chat(messages, format),
      fallbackGenerator
        ? () => fallbackGenerator.chat(messages, format)
        : undefined,
      () => this.fallback.chat(messages, format),
    );
  }

  chatStream(
    messages: Message[],
    format: OllamaFormat,
    onProgress?: (generatedCharacters: number) => void,
  ): Promise<ChatStreamResult> {
    const fallbackGenerator = this.fallbackGenerator;
    return this.withFallback(
      () => this.generator.chatStream(messages, format, onProgress),
      fallbackGenerator
        ? () => fallbackGenerator.chatStream(messages, format, onProgress)
        : undefined,
      () => this.fallback.chatStream(messages, format, onProgress),
    );
  }

  private async withFallback<T>(
    generate: () => Promise<T>,
    fallbackGenerator: (() => Promise<T>) | undefined,
    fallback: () => Promise<T>,
  ): Promise<T> {
    try {
      return await generate();
    } catch (primaryError) {
      if (!isFallbackEligibleGeminiError(primaryError)) throw primaryError;

      let geminiFallbackError: unknown;
      if (fallbackGenerator) {
        this.warn(
          "Gemini principal indisponível; tentando o modelo Gemini de fallback.",
          primaryError,
        );
        try {
          return await fallbackGenerator();
        } catch (error) {
          if (!isFallbackEligibleGeminiError(error)) throw error;
          geminiFallbackError = error;
          this.warn(
            "O modelo Gemini de fallback também está indisponível; usando Ollama.",
            error,
          );
        }
      } else {
        this.warn(
          "Gemini principal indisponível; usando Ollama como fallback.",
          primaryError,
        );
      }

      try {
        return await fallback();
      } catch (ollamaError) {
        const failures = [primaryError, geminiFallbackError]
          .filter((error): error is Error => error instanceof Error)
          .map((error) => error.message);
        const detail =
          ollamaError instanceof Error
            ? ollamaError.message
            : String(ollamaError);
        throw new Error(
          `${failures.join("; ")}; o fallback do Ollama também falhou: ${detail}`,
          { cause: ollamaError },
        );
      }
    }
  }
}

function isFallbackEligibleGeminiError(
  error: unknown,
): error is GeminiApiError {
  return (
    error instanceof GeminiApiError &&
    [404, 429, 503].includes(error.statusCode)
  );
}

function toGeminiSchema(schema: Record<string, unknown>): GeminiSchema {
  const result: GeminiSchema = {};
  if (typeof schema.type === "string") {
    result.type = schema.type.toUpperCase();
  }
  if (isRecord(schema.properties)) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([name, property]) => [
        name,
        isRecord(property) ? toGeminiSchema(property) : property,
      ]),
    );
  }
  if (isRecord(schema.items)) {
    result.items = toGeminiSchema(schema.items);
  }
  for (const key of schemaKeys) {
    if (key in schema) result[key] = schema[key];
  }
  return result;
}

async function getContent(response: Response): Promise<string> {
  let result: unknown;
  try {
    result = await response.json();
  } catch {
    throw new Error("Gemini retornou uma resposta JSON inválida.");
  }
  const content = getChunkContent(result);
  if (!content.trim()) {
    throw new Error("Gemini não retornou conteúdo para a resposta.");
  }
  return content;
}

function getChunkContent(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.candidates)) return "";
  const candidate = value.candidates[0];
  if (!isRecord(candidate) || !isRecord(candidate.content)) return "";
  if (!Array.isArray(candidate.content.parts)) return "";
  return candidate.content.parts
    .filter(
      (part): part is Record<string, unknown> & { text: string } =>
        isRecord(part) &&
        typeof part.text === "string" &&
        part.thought !== true,
    )
    .map((part) => part.text)
    .join("");
}

function getUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value) || !isRecord(value.usageMetadata)) return undefined;
  const { promptTokenCount, candidatesTokenCount, totalTokenCount } =
    value.usageMetadata;
  if (
    typeof promptTokenCount !== "number" ||
    typeof candidatesTokenCount !== "number" ||
    typeof totalTokenCount !== "number" ||
    !Number.isInteger(promptTokenCount) ||
    !Number.isInteger(candidatesTokenCount) ||
    !Number.isInteger(totalTokenCount) ||
    promptTokenCount < 0 ||
    candidatesTokenCount < 0 ||
    totalTokenCount < 0
  ) {
    return undefined;
  }
  const outputTokens = totalTokenCount - promptTokenCount;
  if (outputTokens < candidatesTokenCount) return undefined;
  return {
    promptTokens: promptTokenCount,
    outputTokens,
    totalTokens: totalTokenCount,
  };
}

async function createApiError(response: Response): Promise<GeminiApiError> {
  const body = await response.text();
  let detail = body;
  try {
    const parsed: unknown = JSON.parse(body);
    if (isRecord(parsed) && isRecord(parsed.error)) {
      detail =
        typeof parsed.error.message === "string" ? parsed.error.message : body;
    }
  } catch {
    detail = body;
  }
  const conciseDetail = detail.replace(/\s+/g, " ").trim().slice(0, 300);
  return new GeminiApiError(
    response.status,
    `Gemini retornou HTTP ${response.status}${
      conciseDetail ? `: ${conciseDetail}` : "."
    }`,
  );
}

function getErrorMessage(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") {
    return `Gemini: ${error.message}`;
  }
  return "Gemini retornou um erro durante a geração.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
