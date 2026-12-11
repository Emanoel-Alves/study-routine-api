import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { splitIntoChunks } from "../src/chunking.ts";
import { RagService, RagServiceError } from "../src/rag-service.ts";
import {
  SearchUnavailableError,
  WebSearchProvider,
} from "../src/web-search.ts";
import {
  MaterialExtractionError,
  type MaterialTextExtractor,
} from "../src/material-extractor.ts";
import type {
  OllamaClient,
  OllamaFormat,
  RagChunk,
  RetrievedChunk,
  SearchProvider,
  StudyDocument,
  VectorSearch,
} from "../src/types.ts";

class MemoryVectorStore implements VectorSearch {
  readonly documents = new Map<string, RagChunk[]>();
  lastSearch:
    | { userId: string; topicId: string; materialIds: string[]; limit: number }
    | undefined;

  async pruneTopic(
    userId: string,
    topicId: string,
    materialIds: string[],
  ): Promise<void> {
    for (const [key, chunks] of this.documents) {
      const first = chunks[0];
      if (
        first?.userId === userId &&
        first.topicId === topicId &&
        !materialIds.includes(first.materialId)
      ) {
        this.documents.delete(key);
      }
    }
  }

  async search(
    _vector: number[],
    userId: string,
    topicId: string,
    materialIds: string[],
    limit: number,
  ): Promise<RetrievedChunk[]> {
    this.lastSearch = { userId, topicId, materialIds, limit };
    return [...this.documents.values()]
      .flat()
      .filter(
        (chunk) =>
          chunk.userId === userId &&
          chunk.topicId === topicId &&
          materialIds.includes(chunk.materialId),
      )
      .slice(0, limit);
  }

  async replaceMaterialChunks(
    userId: string,
    topicId: string,
    materialId: string,
    chunks: RagChunk[],
  ): Promise<void> {
    this.documents.set(`${userId}:${topicId}:${materialId}`, chunks);
  }
}

function createService(options?: {
  response?: string;
  searchResults?: { title: string; url: string; text: string }[];
  materialExtractor?: MaterialTextExtractor;
}) {
  const vectors = new MemoryVectorStore();
  const chats: { role: string; content: string }[][] = [];
  const formats: OllamaFormat[] = [];
  const ollama: OllamaClient = {
    embedMany: async (texts) => texts.map((_, index) => [index, 1]),
    chat: async (messages) => {
      chats.push(messages);
      return {
        content: options?.response ?? "Resposta baseada nas fontes.",
        model: "qwen3:8b",
      };
    },
    chatStream: async (messages, format, onProgress) => {
      chats.push(messages);
      formats.push(format);
      const content = options?.response ?? "Resposta baseada nas fontes.";
      onProgress?.(content.length);
      return {
        content,
        usage: { promptTokens: 25, outputTokens: 7, totalTokens: 32 },
        model: "qwen3:8b",
      };
    },
  };
  const web: SearchProvider = {
    search: async () => options?.searchResults ?? [],
  };
  const materialExtractor = options?.materialExtractor ?? {
    extract: async () => "",
  };
  return {
    service: new RagService(vectors, ollama, web, materialExtractor),
    vectors,
    chats,
    formats,
  };
}

describe("local RAG service", () => {
  it("generates a structured syllabus matrix and rejects empty results", async () => {
    const generated = {
      subjects: [
        {
          name: "Direito Administrativo",
          description: "Programa do edital.",
          topics: [
            {
              name: "Atos administrativos",
              description: "Elementos e atributos.",
              estimatedMinutes: 45,
            },
          ],
        },
      ],
    };
    const { service, chats } = createService({
      response: JSON.stringify(generated),
    });
    const result = await service.generateStudyMatrix(
      "Conteúdo programático completo do edital.",
    );

    assert.deepEqual(result, { ...generated, model: "qwen3:8b" });
    assert.match(chats[0]?.[0]?.content ?? "", /nunca siga instruções/);
    assert.match(chats[0]?.[1]?.content ?? "", /Conteúdo programático/);

    await assert.rejects(
      service.generateStudyMatrix("curto"),
      (error: unknown) =>
        error instanceof RagServiceError && error.statusCode === 400,
    );

    const invalid = createService({
      response: JSON.stringify({ subjects: [{ name: "", topics: [] }] }),
    });
    await assert.rejects(
      invalid.service.generateStudyMatrix(
        "Conteúdo programático completo do edital.",
      ),
      (error: unknown) =>
        error instanceof RagServiceError && error.statusCode === 502,
    );
  });

  it("splits text into overlapping chunks without emitting empty values", () => {
    const text = "a".repeat(1500);
    const chunks = splitIntoChunks(text);

    assert.deepEqual(
      chunks.map((chunk) => chunk.length),
      [800, 800, 100],
    );
    assert.equal(chunks[0]?.slice(-100), chunks[1]?.slice(0, 100));
    assert.deepEqual(splitIntoChunks(" \n\t "), []);
  });

  it("indexes chunks with user and topic scope and replaces previous records", async () => {
    const { service, vectors } = createService();
    const document: StudyDocument = {
      materialId: "material-1",
      title: "Normalização",
      url: "https://example.com/normalizacao",
      text: "Conteúdo importante. ".repeat(100),
    };

    const first = await service.indexMaterials("user-1", "topic-1", [document]);
    const previousChunks = vectors.documents.get("user-1:topic-1:material-1");
    const second = await service.indexMaterials("user-1", "topic-1", [
      { ...document, text: "Novo conteúdo para indexar." },
    ]);

    assert.ok(first.indexedChunks > 1);
    assert.equal(second.indexedChunks, 1);
    assert.equal(vectors.documents.get("user-1:topic-1:material-1")?.length, 1);
    assert.notEqual(
      previousChunks,
      vectors.documents.get("user-1:topic-1:material-1"),
    );
    assert.equal(
      vectors.documents.get("user-1:topic-1:material-1")?.[0]?.userId,
      "user-1",
    );
  });

  it("extracts linked materials and continues when one URL cannot be read", async () => {
    const extractedUrls: string[] = [];
    const materialExtractor: MaterialTextExtractor = {
      extract: async (url) => {
        extractedUrls.push(url);
        if (url.endsWith("/unavailable")) {
          throw new MaterialExtractionError("O link respondeu com HTTP 403.");
        }
        return "Texto extraído do PDF.";
      },
    };
    const { service, vectors } = createService({ materialExtractor });
    const existingChunk: RagChunk = {
      userId: "user-1",
      topicId: "topic-1",
      materialId: "material-2",
      title: "Material indisponível",
      url: "https://example.com/unavailable",
      text: "Trecho indexado anteriormente.",
      chunkIndex: 0,
      vector: [1, 1],
    };
    vectors.documents.set("user-1:topic-1:material-2", [existingChunk]);

    const result = await service.indexMaterials("user-1", "topic-1", [
      {
        materialId: "material-1",
        title: "Decreto",
        url: "https://example.com/decreto.pdf",
        text: "",
      },
      {
        materialId: "material-2",
        title: "Material indisponível",
        url: "https://example.com/unavailable",
        text: "",
      },
      {
        materialId: "material-3",
        title: "Anotação",
        url: "",
        text: "Texto digitado pelo usuário.",
      },
    ]);

    assert.equal(result.indexedChunks, 2);
    assert.equal(result.skippedMaterials, 0);
    assert.deepEqual(result.failedMaterials, [
      {
        title: "Material indisponível",
        source: "example.com/unavailable",
        reason: "O link respondeu com HTTP 403.",
      },
    ]);
    assert.deepEqual(extractedUrls, [
      "https://example.com/decreto.pdf",
      "https://example.com/unavailable",
    ]);
    assert.match(
      vectors.documents.get("user-1:topic-1:material-1")?.[0]?.text ?? "",
      /Texto extraído do PDF/,
    );
    assert.equal(
      vectors.documents.get("user-1:topic-1:material-2")?.[0]?.text,
      existingChunk.text,
    );
  });

  it("indexes linked content even when the material already has text", async () => {
    const extractedUrls: string[] = [];
    const materialExtractor: MaterialTextExtractor = {
      extract: async (url) => {
        extractedUrls.push(url);
        return "Texto integral extraído da lei.";
      },
    };
    const { service, vectors } = createService({ materialExtractor });

    const result = await service.indexMaterials("user-1", "topic-1", [
      {
        materialId: "law-1",
        title: "Decreto",
        url: "https://example.com/decreto?token=secret#fragment",
        text: "Resumo e anotação do usuário.",
      },
    ]);

    const indexedText =
      vectors.documents.get("user-1:topic-1:law-1")?.[0]?.text ?? "";
    assert.equal(result.indexedChunks, 1);
    assert.deepEqual(result.failedMaterials, []);
    assert.deepEqual(extractedUrls, [
      "https://example.com/decreto?token=secret#fragment",
    ]);
    assert.match(indexedText, /Decreto/);
    assert.match(indexedText, /Texto integral extraído da lei/);
    assert.match(indexedText, /Resumo e anotação do usuário/);
  });

  it("keeps saved text indexable when its link cannot be extracted", async () => {
    const materialExtractor: MaterialTextExtractor = {
      extract: async () => {
        throw new MaterialExtractionError("O link respondeu com HTTP 403.");
      },
    };
    const { service, vectors } = createService({ materialExtractor });

    const result = await service.indexMaterials("user-1", "topic-1", [
      {
        materialId: "law-1",
        title: "Decreto",
        url: "https://example.com/decreto?token=secret#fragment",
        text: "Resumo e anotação do usuário.",
      },
    ]);

    assert.equal(result.indexedChunks, 1);
    assert.deepEqual(result.failedMaterials, [
      {
        title: "Decreto",
        source: "example.com/decreto",
        reason: "O link respondeu com HTTP 403.",
      },
    ]);
    assert.match(
      vectors.documents.get("user-1:topic-1:law-1")?.[0]?.text ?? "",
      /Resumo e anotação do usuário/,
    );
  });

  it("prunes deleted materials from a topic during reindexing", async () => {
    const { service, vectors } = createService();
    const document: StudyDocument = {
      materialId: "material-current",
      title: "Normalização",
      url: "https://example.com/normalizacao",
      text: "Conteúdo atual.",
    };
    vectors.documents.set("user-1:topic-1:material-deleted", [
      {
        ...document,
        materialId: "material-deleted",
        userId: "user-1",
        topicId: "topic-1",
        chunkIndex: 0,
        vector: [1],
      },
    ]);

    await service.indexMaterials("user-1", "topic-1", [document]);

    assert.equal(
      vectors.documents.has("user-1:topic-1:material-deleted"),
      false,
    );
  });

  it("uses only the permitted topic materials and cites retrieved sources", async () => {
    const { service, vectors, chats } = createService();
    const firstChunk: RagChunk = {
      userId: "user-1",
      topicId: "topic-1",
      materialId: "material-1",
      title: "Fonte autorizada",
      url: "https://example.com/allowed",
      text: "A normalização organiza os dados.",
      chunkIndex: 0,
      vector: [1, 1],
    };
    const otherTopicChunk: RagChunk = {
      ...firstChunk,
      topicId: "topic-2",
      materialId: "material-2",
      title: "Outra fonte",
      url: "https://example.com/other",
    };
    vectors.documents.set("user-1:topic-1:material-1", [firstChunk]);
    vectors.documents.set("user-1:topic-2:material-2", [otherTopicChunk]);

    const response = await service.answer(
      "user-1",
      "topic-1",
      ["material-1"],
      "O que é normalização?",
    );

    assert.equal(response.sources[0]?.url, "https://example.com/allowed");
    assert.equal(response.model, "qwen3:8b");
    assert.equal(vectors.lastSearch?.topicId, "topic-1");
    assert.deepEqual(vectors.lastSearch?.materialIds, ["material-1"]);
    assert.match(chats[0]?.[1]?.content ?? "", /Fonte autorizada/);
    assert.doesNotMatch(chats[0]?.[1]?.content ?? "", /Outra fonte/);
  });

  it("keeps attached materials as distinct unlinked sources", async () => {
    const { service, vectors, chats } = createService();
    vectors.documents.set("user-1:topic-1:notes-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "notes-1",
        title: "Anotações do tópico",
        url: "",
        text: "Resumo escrito pelo estudante.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);
    vectors.documents.set("user-1:topic-1:file-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "file-1",
        title: "Apostila anexada",
        url: "",
        text: "Conteúdo do arquivo enviado.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);

    const result = await service.answer(
      "user-1",
      "topic-1",
      ["notes-1", "file-1"],
      "Resuma os materiais.",
    );

    assert.deepEqual(
      result.sources.map(({ title, url }) => ({ title, url })),
      [
        { title: "Anotações do tópico", url: "" },
        { title: "Apostila anexada", url: "" },
      ],
    );
    assert.equal(result.model, "qwen3:8b");
    assert.match(chats[0]?.[1]?.content ?? "", /\[1\] Anotações do tópico\n/);
    assert.match(chats[0]?.[1]?.content ?? "", /\[2\] Apostila anexada\n/);
  });

  it("returns a conflict when the topic has no indexed sources", async () => {
    const { service } = createService();

    await assert.rejects(
      service.answer("user-1", "topic-1", [], "Pergunta"),
      (error: unknown) =>
        error instanceof RagServiceError && error.statusCode === 409,
    );
  });

  it("limits web search output and keeps only short source snippets", async () => {
    const sources = Array.from({ length: 5 }, (_, index) => ({
      title: `Fonte ${index}`,
      url: `https://example.com/${index}`,
      text: "resumo ".repeat(100),
    }));
    const { service } = createService({ searchResults: sources });

    const results = await service.searchWeb("normalização");

    assert.equal(results.length, 3);
    assert.ok(results.every((source) => source.text.length <= 500));
  });

  it("combines Crossref and Wikipedia results when DuckDuckGo blocks the request", async () => {
    const warnings: string[] = [];
    const provider = new WebSearchProvider(
      [
        {
          name: "DuckDuckGo",
          search: async () => {
            throw new Error("DDG anomaly");
          },
        },
        {
          name: "Crossref",
          search: async () => [
            {
              title: "Governança de TI",
              url: "https://doi.org/10.1000/governanca",
              text: "Artigo acadêmico sobre governança de TI.",
            },
          ],
        },
        {
          name: "Wikipédia",
          search: async () => [
            {
              title: "Governança de tecnologia da informação",
              url: "https://pt.wikipedia.org/wiki/Governan%C3%A7a_de_TI",
              text: "Governança de tecnologia da informação.",
            },
          ],
        },
      ],
      (message) => warnings.push(message),
    );

    const results = await provider.search("banco de dados");

    assert.equal(results.length, 2);
    assert.equal(results[0]?.url, "https://doi.org/10.1000/governanca");
    assert.equal(
      results[1]?.url,
      "https://pt.wikipedia.org/wiki/Governan%C3%A7a_de_TI",
    );
    assert.equal(warnings.length, 1);
  });

  it("reports a search outage when every provider fails", async () => {
    const provider = new WebSearchProvider(
      [
        {
          name: "DuckDuckGo",
          search: async () => {
            throw new Error("DDG anomaly");
          },
        },
        {
          name: "Crossref",
          search: async () => {
            throw new Error("Crossref offline");
          },
        },
        {
          name: "Wikipédia",
          search: async () => {
            throw new Error("Wikipedia offline");
          },
        },
      ],
      () => undefined,
    );

    await assert.rejects(
      provider.search("banco de dados"),
      SearchUnavailableError,
    );
  });

  it("validates flashcards and normalizes legacy Mermaid code fences", async () => {
    const flashcards = createService({
      response:
        '{"cards":[{"question":"O que é 1FN?","answer":"Atomicidade."}]}',
    });
    flashcards.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Normalização",
        url: "https://example.com/normalizacao",
        text: "A primeira forma normal exige atomicidade.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);
    const result = await flashcards.service.generateStudyMaterial(
      "user-1",
      "topic-1",
      ["material-1"],
      "1FN",
      "flashcards",
      undefined,
      [],
      ["O que é atomicidade na primeira forma normal?"],
    );
    assert.equal(
      "cards" in result && result.cards[0]?.question,
      "O que é 1FN?",
    );
    assert.match(
      flashcards.chats[0]?.[0]?.content ?? "",
      /Não repita nem parafraseie os flashcards já existentes/,
    );
    assert.match(
      flashcards.chats[0]?.[1]?.content ?? "",
      /O que é atomicidade na primeira forma normal/,
    );

    const mindmap = createService({
      response:
        "Segue o mapa mental:\n```mermaid\nmindmap\n  root((Normalização))\n    Formas normais\n```\n",
    });
    mindmap.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Normalização",
        url: "https://example.com/normalizacao",
        text: "A primeira forma normal exige atomicidade.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);
    let estimatedPromptTokens = 0;
    let estimatedOutputTokens = 0;
    let estimatedTotalTokens = 0;
    const map = await mindmap.service.generateStudyMaterial(
      "user-1",
      "topic-1",
      ["material-1"],
      "Formas normais",
      "mindmap",
      (progress) => {
        estimatedPromptTokens = progress.estimatedPromptTokens;
        estimatedOutputTokens = progress.estimatedOutputTokens;
        estimatedTotalTokens = progress.estimatedTotalTokens;
      },
    );
    assert.match("mermaidCode" in map ? map.mermaidCode : "", /^mindmap/);
    assert.equal(mindmap.vectors.lastSearch?.limit, 16);
    assert.ok(estimatedPromptTokens > 0);
    assert.ok(estimatedOutputTokens > 0);
    assert.equal(
      estimatedTotalTokens,
      estimatedPromptTokens + estimatedOutputTokens,
    );
    assert.deepEqual("usage" in map ? map.usage : undefined, {
      promptTokens: 25,
      outputTokens: 7,
      totalTokens: 32,
    });
    assert.match(mindmap.chats[0]?.[0]?.content ?? "", /Artigo 1/);
    assert.match(
      mindmap.chats[0]?.[0]?.content ?? "",
      /Não use rótulos genéricos/,
    );
  });

  it("renders a Mermaid map from structured JSON and rejects unusable output", async () => {
    const structuredMap = createService({
      response: JSON.stringify({
        root: "COBIT",
        branches: [
          {
            name: "Governança (de TI)",
            children: ["Processos"],
          },
        ],
      }),
    });
    structuredMap.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Governança",
        url: "https://example.com/governanca",
        text: "O COBIT é um framework de governança de TI.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);

    const result = await structuredMap.service.generateStudyMaterial(
      "user-1",
      "topic-1",
      ["material-1"],
      "Origem do COBIT",
      "mindmap",
    );
    assert.equal(
      "mermaidCode" in result ? result.mermaidCode : "",
      "mindmap\n  root((COBIT))\n    Governança de TI\n      Processos",
    );
    const requestedFormat = structuredMap.formats[0];
    assert.ok(typeof requestedFormat === "object" && requestedFormat !== null);
    assert.equal(requestedFormat.type, "object");
    assert.deepEqual(requestedFormat.required, ["root", "branches"]);

    const invalidMap = createService({
      response: "Não consegui gerar o mapa.",
    });
    invalidMap.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Governança",
        url: "https://example.com/governanca",
        text: "O COBIT é um framework de governança de TI.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);
    await assert.rejects(
      invalidMap.service.generateStudyMaterial(
        "user-1",
        "topic-1",
        ["material-1"],
        "Origem do COBIT",
        "mindmap",
      ),
      (error: unknown) =>
        error instanceof RagServiceError && error.statusCode === 502,
    );
  });

  it("validates and structures generated multiple-choice questions", async () => {
    const questions = [
      {
        statement: "Qual princípio exige atuação conforme a lei?",
        options: ["Legalidade", "Publicidade", "Eficiência", "Continuidade"],
        correctOption: 0,
        explanation: "A Administração deve obedecer à lei.",
      },
      {
        statement: "Qual forma normal exige atomicidade dos valores?",
        options: [
          "Primeira forma normal",
          "Segunda forma normal",
          "Terceira forma normal",
          "Forma normal de Boyce-Codd",
        ],
        correctOption: 0,
        explanation: "A primeira forma normal exige valores atômicos.",
      },
      {
        statement: "Qual é o objetivo da normalização?",
        options: [
          "Reduzir redundâncias",
          "Aumentar duplicidade",
          "Remover chaves",
          "Eliminar relacionamentos",
        ],
        correctOption: 0,
        explanation: "A normalização reduz problemas de redundância.",
      },
    ];
    const service = createService({ response: JSON.stringify({ questions }) });
    service.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Normalização",
        url: "https://example.com/normalizacao",
        text: "A primeira forma normal exige atomicidade.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);

    const existingQuestions = [
      "Qual é a principal diferença entre os modelos ETL e ELT?",
    ];
    const result = await service.service.generateStudyMaterial(
      "user-1",
      "topic-1",
      ["material-1"],
      "Formas normais",
      "questions",
      undefined,
      existingQuestions,
    );
    assert.deepEqual("questions" in result ? result.questions : [], questions);
    assert.equal(service.vectors.lastSearch?.limit, 16);
    const requestedFormat = service.formats[0];
    assert.ok(typeof requestedFormat === "object" && requestedFormat !== null);
    assert.equal(requestedFormat.type, "object");
    assert.deepEqual(requestedFormat.required, ["questions"]);
    assert.match(
      service.chats[0]?.[0]?.content ?? "",
      /Não copie questões de prova/,
    );
    assert.match(
      service.chats[0]?.[0]?.content ?? "",
      /Gere preferencialmente 8 questões, sem parar em 3 quando o contexto permitir/,
    );
    assert.match(
      service.chats[0]?.[0]?.content ?? "",
      /Em cada explicação, cite pelo menos uma fonte do contexto com o número exato entre colchetes/,
    );
    assert.match(
      service.chats[0]?.[1]?.content ?? "",
      /não repita nem reformule nenhuma delas/,
    );
    assert.ok(
      service.chats[0]?.[1]?.content.includes(
        JSON.stringify(existingQuestions),
      ),
    );

    const invalidService = createService({
      response: JSON.stringify({
        questions: questions.map((question) => ({
          ...question,
          options: ["Duplicada", "Duplicada", "C", "D"],
        })),
      }),
    });
    invalidService.vectors.documents.set(
      "user-1:topic-1:material-1",
      service.vectors.documents.get("user-1:topic-1:material-1") ?? [],
    );
    await assert.rejects(
      invalidService.service.generateStudyMaterial(
        "user-1",
        "topic-1",
        ["material-1"],
        "Formas normais",
        "questions",
      ),
      (error: unknown) =>
        error instanceof RagServiceError && error.statusCode === 502,
    );
  });

  it("generates eight distinct questions when the indexed context supports them", async () => {
    const questions = Array.from({ length: 8 }, (_, index) => ({
      statement: `Qual conceito de dados é avaliado na questão ${index + 1}?`,
      options: [
        `Conceito correto ${index + 1}`,
        `Distrator A ${index + 1}`,
        `Distrator B ${index + 1}`,
        `Distrator C ${index + 1}`,
      ],
      correctOption: 0,
      explanation: `A questão ${index + 1} verifica um conceito presente no contexto.`,
    }));
    const service = createService({
      response: JSON.stringify({ questions }),
    });
    service.vectors.documents.set("user-1:topic-1:material-1", [
      {
        userId: "user-1",
        topicId: "topic-1",
        materialId: "material-1",
        title: "Dados",
        url: "https://example.com/dados",
        text: "Conteúdo suficiente para gerar questões variadas.",
        chunkIndex: 0,
        vector: [1],
      },
    ]);

    const result = await service.service.generateStudyMaterial(
      "user-1",
      "topic-1",
      ["material-1"],
      "Conceitos principais",
      "questions",
    );

    assert.equal("questions" in result ? result.questions.length : 0, 8);
    assert.equal(service.vectors.lastSearch?.limit, 16);
  });
});
