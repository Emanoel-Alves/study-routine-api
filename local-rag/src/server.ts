import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { GeminiHttpClient, GeminiRagClient } from "./gemini-client.ts";
import { LanceVectorStore } from "./lance-vector-store.ts";
import { OllamaHttpClient } from "./ollama-client.ts";
import { RagService, RagServiceError } from "./rag-service.ts";
import type { StudyDocument } from "./types.ts";
import { SearchUnavailableError, WebSearchProvider } from "./web-search.ts";

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "127.0.0.1";
const secret = process.env.LOCAL_RAG_SECRET;
const ollamaBaseUrl = process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434";
const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
const geminiModel = process.env.GEMINI_MODEL?.trim() || "gemini-3.6-flash";
const configuredGeminiFallbackModel =
  process.env.GEMINI_FALLBACK_MODEL?.trim() || "gemini-3.5-flash-lite";
const geminiFallbackModel =
  configuredGeminiFallbackModel === geminiModel
    ? undefined
    : configuredGeminiFallbackModel;
const ollamaChatModel = process.env.OLLAMA_CHAT_MODEL ?? "qwen3:8b";
const activeModel = geminiApiKey ? geminiModel : ollamaChatModel;

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("PORT precisa ser um inteiro entre 1 e 65535.");
}
if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
  throw new Error(
    "O worker local deve aceitar conexões somente do próprio PC.",
  );
}
if (secret === undefined || Buffer.byteLength(secret) < 32) {
  throw new Error("LOCAL_RAG_SECRET precisa ter pelo menos 32 bytes.");
}
const apiSecret = secret;
const ollamaUrl = new URL(ollamaBaseUrl);
if (
  (ollamaUrl.hostname !== "127.0.0.1" &&
    ollamaUrl.hostname !== "::1" &&
    ollamaUrl.hostname !== "localhost") ||
  (ollamaUrl.protocol !== "http:" && ollamaUrl.protocol !== "https:")
) {
  throw new Error("OLLAMA_BASE_URL deve apontar para o Ollama local.");
}

const databasePath = resolve(process.env.LOCAL_RAG_DATA_DIR ?? "./data");
const embeddingsClient = new OllamaHttpClient({
  baseUrl: ollamaUrl.toString(),
  embedModel: process.env.OLLAMA_EMBED_MODEL ?? "nomic-embed-text",
  chatModel: ollamaChatModel,
});
const ragClient = geminiApiKey
  ? new GeminiRagClient(
      embeddingsClient,
      new GeminiHttpClient({ apiKey: geminiApiKey, model: geminiModel }),
      embeddingsClient,
      geminiFallbackModel
        ? new GeminiHttpClient({
            apiKey: geminiApiKey,
            model: geminiFallbackModel,
          })
        : undefined,
    )
  : embeddingsClient;
const service = new RagService(
  new LanceVectorStore(databasePath),
  ragClient,
  new WebSearchProvider(),
);

const app = Fastify({ logger: true, bodyLimit: 2_500_000 });
app.log.info(
  {
    provider: geminiApiKey ? "Gemini" : "Ollama",
    model: activeModel,
    fallbackModel: geminiApiKey ? geminiFallbackModel : undefined,
    localFallbackModel: geminiApiKey ? ollamaChatModel : undefined,
  },
  "Provedor de geração RAG configurado.",
);

interface SearchBody {
  query: string;
}

interface MatrixBody {
  syllabus: string;
}

interface IndexBody {
  userId: string;
  topicId: string;
  documents: StudyDocument[];
}

interface TopicAiBody {
  userId: string;
  topicId: string;
  materialIds: string[];
  existingQuestions?: string[];
  existingFlashcards?: string[];
  question?: string;
  prompt?: string;
  mode?: "flashcards" | "mindmap" | "questions";
}

async function requireApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const provided = request.headers["x-api-key"];
  if (typeof provided !== "string" || !safeEqual(provided, apiSecret)) {
    await reply.code(401).send({ error: "Não autorizado." });
  }
}

function safeEqual(first: string, second: string): boolean {
  const firstBytes = Buffer.from(first);
  const secondBytes = Buffer.from(second);
  return (
    firstBytes.length === secondBytes.length &&
    timingSafeEqual(firstBytes, secondBytes)
  );
}

app.get("/health", async () => ({ status: "ok" }));

app.post<{ Body: MatrixBody }>(
  "/matrix/generate",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["syllabus"],
        properties: {
          syllabus: { type: "string", minLength: 20, maxLength: 30_000 },
        },
      },
    },
  },
  async (request) => service.generateStudyMatrix(request.body.syllabus),
);

app.post<{ Body: SearchBody }>(
  "/search",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: { query: { type: "string", minLength: 2, maxLength: 500 } },
      },
    },
  },
  async (request) => ({
    sources: await service.searchWeb(request.body.query.trim()),
  }),
);

app.post<{ Body: IndexBody }>(
  "/index",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        type: "object",
        additionalProperties: false,
        required: ["userId", "topicId", "documents"],
        properties: {
          userId: { type: "string", minLength: 1, maxLength: 64 },
          topicId: { type: "string", minLength: 1, maxLength: 64 },
          documents: {
            type: "array",
            maxItems: 100,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["materialId", "title", "url", "text"],
              properties: {
                materialId: { type: "string", minLength: 1, maxLength: 64 },
                title: { type: "string", minLength: 1, maxLength: 200 },
                url: { type: "string", maxLength: 2048 },
                text: { type: "string", maxLength: 20_000 },
              },
            },
          },
        },
      },
    },
  },
  async (request) => {
    for (const document of request.body.documents) {
      if (document.url && !isHttpUrl(document.url)) {
        throw new RagServiceError("A fonte precisa ser uma URL HTTP(S).", 400);
      }
    }
    return service.indexMaterials(
      request.body.userId,
      request.body.topicId,
      request.body.documents,
    );
  },
);

const topicAiSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "topicId", "materialIds"],
  properties: {
    userId: { type: "string", minLength: 1, maxLength: 64 },
    topicId: { type: "string", minLength: 1, maxLength: 64 },
    materialIds: {
      type: "array",
      maxItems: 100,
      items: { type: "string", minLength: 1, maxLength: 64 },
    },
    existingQuestions: {
      type: "array",
      maxItems: 50,
      items: { type: "string", minLength: 1, maxLength: 500 },
    },
    existingFlashcards: {
      type: "array",
      maxItems: 50,
      items: { type: "string", minLength: 1, maxLength: 500 },
    },
    question: { type: "string", minLength: 2, maxLength: 4000 },
    prompt: { type: "string", minLength: 1, maxLength: 1000 },
    mode: { type: "string", enum: ["flashcards", "mindmap", "questions"] },
  },
} as const;

app.post<{ Body: TopicAiBody }>(
  "/chat",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        ...topicAiSchema,
        required: ["userId", "topicId", "materialIds", "question"],
      },
    },
  },
  async (request) =>
    service.answer(
      request.body.userId,
      request.body.topicId,
      request.body.materialIds,
      request.body.question ?? "",
    ),
);

app.post<{ Body: TopicAiBody }>(
  "/generate",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        ...topicAiSchema,
        required: ["userId", "topicId", "materialIds", "prompt", "mode"],
      },
    },
  },
  async (request) =>
    service.generateStudyMaterial(
      request.body.userId,
      request.body.topicId,
      request.body.materialIds,
      request.body.prompt ?? "",
      request.body.mode ?? "flashcards",
      undefined,
      request.body.existingQuestions,
      request.body.existingFlashcards,
    ),
);

app.post<{ Body: TopicAiBody }>(
  "/generate/stream",
  {
    preHandler: requireApiKey,
    schema: {
      body: {
        ...topicAiSchema,
        required: ["userId", "topicId", "materialIds", "prompt", "mode"],
      },
    },
  },
  async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });

    const send = (event: unknown): void => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.write(`${JSON.stringify(event)}\n`);
      }
    };

    try {
      const result = await service.generateStudyMaterial(
        request.body.userId,
        request.body.topicId,
        request.body.materialIds,
        request.body.prompt ?? "",
        request.body.mode ?? "flashcards",
        (progress) => send({ type: "progress", ...progress }),
        request.body.existingQuestions,
        request.body.existingFlashcards,
      );
      send({ type: "result", result });
    } catch (error) {
      request.log.error(error);
      send({
        type: "error",
        error:
          error instanceof Error
            ? error.message
            : "Não foi possível gerar o material de estudo.",
      });
    } finally {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) {
        reply.raw.end();
      }
    }
  },
);

app.setErrorHandler((error, request, reply) => {
  request.log.error(error);
  const isValidationError =
    typeof error === "object" && error !== null && "validation" in error;
  const statusCode =
    error instanceof RagServiceError
      ? error.statusCode
      : error instanceof SearchUnavailableError
        ? 503
        : isValidationError
          ? 400
          : 500;
  const message =
    error instanceof RagServiceError
      ? error.message
      : error instanceof SearchUnavailableError
        ? error.message
        : isValidationError
          ? "Dados inválidos."
          : "Não foi possível processar a solicitação de IA.";
  return reply.code(statusCode).send({ error: message });
});

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username.length === 0 &&
      url.password.length === 0
    );
  } catch {
    return false;
  }
}

await app.listen({ port, host });
