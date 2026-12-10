import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { buildApp } from "../src/app.ts";
import type {
  Contest,
  ContestList,
  ContestStore,
  ContestUpdate,
} from "../src/contests.ts";
import { LocalRagClient } from "../src/local-rag-client.ts";
import { MemoryContentStore } from "./memory-content-store.ts";
import { MemoryPlanningStore } from "./memory-planning-store.ts";
import { MemoryQuestionStore } from "./memory-question-store.ts";
import type { User, UserStore } from "../src/users.ts";

const webOrigin = "http://localhost:5173";
const inviteCode = "invite-code-for-tests-is-long-enough";

class MemoryUserStore implements UserStore {
  private readonly users = new Map<string, User>();

  async findByEmail(email: string): Promise<User | null> {
    return (
      [...this.users.values()].find((user) => user.email === email) ?? null
    );
  }

  async findById(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  async create(email: string, passwordHash: string): Promise<User> {
    if (await this.findByEmail(email)) {
      throw Object.assign(new Error("Duplicate email"), { code: 11000 });
    }
    const user = {
      id: `user-${this.users.size + 1}`,
      email,
      passwordHash,
      createdAt: new Date(),
    };
    this.users.set(user.id, user);
    return user;
  }
}

const users = new MemoryUserStore();
const content = new MemoryContentStore();
const planning = new MemoryPlanningStore();
const questionStore = new MemoryQuestionStore();
class MemoryContestStore implements ContestStore {
  private readonly contestsByUser = new Map<string, Contest[]>();
  private readonly activeByUser = new Map<string, string>();

  async listForUser(userId: string): Promise<ContestList> {
    let contests = this.contestsByUser.get(userId);
    if (!contests) {
      contests = [
        {
          id: `${userId}:default`,
          name: "UFC — Pré-edital",
          createdAt: new Date(),
          registrationDeadline: null,
          examDate: null,
        },
      ];
      this.contestsByUser.set(userId, contests);
    }
    const activeContestId =
      this.activeByUser.get(userId) ?? contests[0]?.id ?? "";
    return { contests: [...contests], activeContestId };
  }

  async createForUser(userId: string, name: string): Promise<Contest | null> {
    const result = await this.listForUser(userId);
    if (
      result.contests.some(
        (contest) => contest.name.toLowerCase() === name.toLowerCase(),
      )
    ) {
      return null;
    }
    const contest = {
      id: `contest-${result.contests.length}`,
      name,
      createdAt: new Date(),
      registrationDeadline: null,
      examDate: null,
    };
    this.contestsByUser.set(userId, [...result.contests, contest]);
    this.activeByUser.set(userId, contest.id);
    return contest;
  }

  async updateForUser(
    userId: string,
    contestId: string,
    input: ContestUpdate,
  ): Promise<Contest | null> {
    const contests = (await this.listForUser(userId)).contests;
    const contest = contests.find((item) => item.id === contestId);
    if (!contest) return null;
    if (
      input.name !== undefined &&
      contests.some(
        (item) =>
          item.id !== contestId &&
          item.name.toLowerCase() === input.name?.trim().toLowerCase(),
      )
    ) {
      return null;
    }
    if (input.name !== undefined) contest.name = input.name.trim();
    if (input.registrationDeadline !== undefined) {
      contest.registrationDeadline = input.registrationDeadline;
    }
    if (input.examDate !== undefined) contest.examDate = input.examDate;
    return contest;
  }

  async deleteForUser(
    userId: string,
    contestId: string,
  ): Promise<"deleted" | "not-found" | "last-contest"> {
    const contests = (await this.listForUser(userId)).contests;
    const index = contests.findIndex((contest) => contest.id === contestId);
    if (index < 0) return "not-found";
    if (contests.length <= 1) return "last-contest";
    contests.splice(index, 1);
    this.contestsByUser.set(userId, contests);
    if (this.activeByUser.get(userId) === contestId) {
      this.activeByUser.set(userId, contests[0]!.id);
    }
    return "deleted";
  }

  async activateForUser(
    userId: string,
    contestId: string,
  ): Promise<Contest | null> {
    const result = await this.listForUser(userId);
    const contest = result.contests.find((item) => item.id === contestId);
    if (contest) this.activeByUser.set(userId, contest.id);
    return contest ?? null;
  }

  async getContestId(userId: string, requestedId?: string): Promise<string> {
    const result = await this.listForUser(userId);
    const id = requestedId || result.activeContestId;
    if (!result.contests.some((contest) => contest.id === id)) {
      throw Object.assign(new Error("Concurso não autorizado."), {
        statusCode: 403,
      });
    }
    return id;
  }
}
const contests = new MemoryContestStore();
const localRagRequests: { path: string; body: Record<string, unknown> }[] = [];
const generatedQuestions = [
  {
    statement: "Qual princípio limita a atuação da Administração?",
    options: ["Legalidade", "Publicidade", "Eficiência", "Continuidade"],
    correctOption: 0,
    explanation: "A Administração deve atuar conforme a lei.",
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
    explanation: "A primeira forma normal evita valores não atômicos.",
  },
  {
    statement: "Qual é o objetivo principal da normalização?",
    options: [
      "Reduzir redundâncias",
      "Aumentar duplicidade",
      "Remover chaves",
      "Eliminar relacionamentos",
    ],
    correctOption: 0,
    explanation: "A normalização organiza dados e reduz redundâncias.",
  },
];
const newGeneratedQuestion = {
  statement: "Qual característica distingue a segunda forma normal?",
  options: [
    "A ausência de dependências parciais",
    "A ausência de atributos multivalorados",
    "A remoção de todas as chaves",
    "A eliminação de relacionamentos",
  ],
  correctOption: 0,
  explanation:
    "A segunda forma normal elimina dependências parciais de atributos não chave.",
};
const localRagClient = new LocalRagClient(
  {
    url: "https://local-rag.example",
    secret: "test-local-rag-secret-with-at-least-32-bytes",
  },
  async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    localRagRequests.push({ path, body });

    if (path === "/generate/stream") {
      const result =
        body.mode === "mindmap"
          ? {
              mermaidCode: "mindmap\n  root((RAG))\n    Contexto",
              sources: [{ title: "Anotações anexadas", url: "", text: "" }],
              usage: { promptTokens: 32, outputTokens: 18, totalTokens: 50 },
              model: "gemini-3.8-flash",
            }
          : body.mode === "questions"
            ? {
                questions:
                  Array.isArray(body.existingQuestions) &&
                  body.existingQuestions.length > 0
                    ? [
                        generatedQuestions[0],
                        generatedQuestions[0],
                        newGeneratedQuestion,
                      ]
                    : generatedQuestions,
                sources: [{ title: "Anotações anexadas", url: "", text: "" }],
                usage: {
                  promptTokens: 32,
                  outputTokens: 18,
                  totalTokens: 50,
                },
                model: "gemini-3.8-flash",
              }
            : {
                cards:
                  Array.isArray(body.existingFlashcards) &&
                  body.existingFlashcards.length > 0
                    ? [
                        {
                          question: "O que é RAG?",
                          answer: "Resposta repetida.",
                        },
                        {
                          question: "Qual a função do índice vetorial?",
                          answer: "Localizar trechos semelhantes.",
                        },
                      ]
                    : [
                        {
                          question: "O que é RAG?",
                          answer: "Geração aumentada por recuperação.",
                        },
                      ],
                sources: [],
                usage: { promptTokens: 32, outputTokens: 18, totalTokens: 50 },
              };
      return new Response(
        [
          JSON.stringify({
            type: "progress",
            estimatedPromptTokens: 80,
            estimatedOutputTokens: 12,
            estimatedTotalTokens: 92,
          }),
          JSON.stringify({ type: "result", result }),
        ].join("\n"),
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    }

    const result =
      path === "/matrix/generate"
        ? {
            model: "qwen3:8b",
            subjects: [
              {
                name: "Direito Administrativo",
                description: "Programa do edital.",
                topics: [
                  {
                    name: "Atos administrativos",
                    description: "Elementos e atributos.",
                    estimatedMinutes: 30,
                  },
                ],
              },
            ],
          }
        : path === "/search"
          ? {
              sources: body.query.includes("sem link")
                ? [{ title: "Fonte sem link", url: "", text: "Trecho." }]
                : [
                    {
                      title: "Introdução ao RAG",
                      url: "https://example.com/rag",
                      text: "RAG combina recuperação de contexto e geração.",
                    },
                  ],
            }
          : path === "/index"
            ? {
                indexedChunks: 2,
                skippedMaterials: 0,
                failedMaterials: [],
              }
            : path === "/chat"
              ? {
                  answer: "RAG recupera fontes antes de gerar a resposta.",
                  model: "gemini-3.8-flash",
                  sources: [
                    {
                      title: "Introdução ao RAG",
                      url: "https://example.com/rag",
                      text: "",
                    },
                  ],
                }
              : body.mode === "questions"
                ? {
                    questions: generatedQuestions,
                    sources: [],
                    model: "gemini-3.8-flash",
                  }
                : body.mode === "mindmap"
                  ? {
                      mermaidCode: "mindmap\n  root((RAG))\n    Contexto",
                      sources: [],
                      model: "gemini-3.8-flash",
                    }
                  : {
                      cards: [
                        {
                          question: "O que é RAG?",
                          answer: "Geração aumentada por recuperação.",
                        },
                      ],
                      sources: [],
                      usage: {
                        promptTokens: 32,
                        outputTokens: 18,
                        totalTokens: 50,
                      },
                      model: "gemini-3.8-flash",
                    };
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
);
const app = await buildApp({
  webOrigin,
  jwtSecret: "a-test-secret-that-is-long-enough-for-hs256",
  inviteCode,
  authRateLimitMax: 20,
  userStore: users,
  contentStore: content,
  planningStore: planning,
  questionStore,
});
const contentApp = await buildApp({
  webOrigin,
  jwtSecret: "a-test-secret-that-is-long-enough-for-hs256",
  inviteCode,
  authRateLimitMax: 20,
  globalRateLimitMax: 200,
  userStore: users,
  contentStore: content,
  planningStore: planning,
  questionStore,
  contestStore: contests,
  localRagClient,
});

describe("API fundamentals", () => {
  before(async () => {
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it("returns the API health status", async () => {
    const response = await app.inject({ method: "GET", url: "/api/health" });

    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "ok" });
  });

  it("allows requests from the configured frontend origin", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: webOrigin },
    });

    assert.equal(response.headers["access-control-allow-origin"], webOrigin);
    assert.equal(response.headers["access-control-allow-credentials"], "true");
  });

  it("allows authenticated PATCH requests from the configured frontend", async () => {
    const response = await app.inject({
      method: "OPTIONS",
      url: "/api/planning/preferences",
      headers: {
        origin: webOrigin,
        "access-control-request-method": "PATCH",
        "access-control-request-headers":
          "authorization,content-type,x-contest-id",
      },
    });

    assert.equal(response.statusCode, 204);
    assert.equal(response.headers["access-control-allow-origin"], webOrigin);
    assert.equal(response.headers["access-control-allow-credentials"], "true");
    assert.match(
      response.headers["access-control-allow-methods"] ?? "",
      /\bPATCH\b/,
    );
    assert.match(
      response.headers["access-control-allow-headers"] ?? "",
      /authorization/i,
    );
    assert.match(
      response.headers["access-control-allow-headers"] ?? "",
      /x-contest-id/i,
    );
  });

  it("does not allow requests from an unconfigured origin", async () => {
    const untrustedOrigin = "https://untrusted.example";
    const response = await app.inject({
      method: "GET",
      url: "/api/health",
      headers: { origin: untrustedOrigin },
    });

    assert.equal(response.headers["access-control-allow-origin"], undefined);

    const forgedLogout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { origin: untrustedOrigin },
    });
    assert.equal(forgedLogout.statusCode, 403);
  });

  it("requires authentication to access the current user", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/auth/me",
    });

    assert.equal(response.statusCode, 401);
  });

  it("rejects account creation without the private invite code", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: "student@example.com",
        password: "a-very-long-password",
        inviteCode: "incorrect-invite-code-is-long-enough",
      },
    });

    assert.equal(response.statusCode, 403);
  });

  it("registers an invited user and returns an authenticated identity", async () => {
    const registration = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: " Student@Example.com ",
        password: "a-very-long-password",
        inviteCode,
      },
    });

    assert.equal(registration.statusCode, 201);
    const registrationBody = registration.json<{
      accessToken: string;
      user: { id: string; email: string };
    }>();
    assert.equal(registrationBody.user.email, "student@example.com");
    assert.equal("passwordHash" in registrationBody.user, false);
    const setCookie = registration.headers["set-cookie"];
    assert.ok(setCookie);
    const cookieHeader = (
      Array.isArray(setCookie) ? setCookie[0] : setCookie
    )?.split(";")[0];
    assert.ok(cookieHeader);
    assert.match(setCookie.toString(), /HttpOnly/i);
    assert.match(setCookie.toString(), /SameSite=Lax/i);
    assert.match(setCookie.toString(), /Max-Age=2592000/i);

    const identity = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${registrationBody.accessToken}` },
    });
    assert.equal(identity.statusCode, 200);
    assert.deepEqual(identity.json(), { user: registrationBody.user });

    const restored = await app.inject({
      method: "POST",
      url: "/api/auth/session",
      headers: { cookie: cookieHeader },
    });
    assert.equal(restored.statusCode, 200);
    assert.deepEqual(
      restored.json<{ user: unknown }>().user,
      registrationBody.user,
    );
    assert.ok(restored.json<{ accessToken: string }>().accessToken);

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie: cookieHeader },
    });
    assert.equal(logout.statusCode, 204);
    assert.match(logout.headers["set-cookie"]?.toString() ?? "", /Max-Age=0/i);
  });

  it("uses secure cross-site cookies for an HTTPS frontend", async () => {
    const secureApp = await buildApp({
      webOrigin: "https://study.example",
      jwtSecret: "a-test-secret-that-is-long-enough-for-hs256",
      inviteCode,
      userStore: new MemoryUserStore(),
      contentStore: new MemoryContentStore(),
      planningStore: new MemoryPlanningStore(),
      questionStore: new MemoryQuestionStore(),
    });
    await secureApp.ready();
    try {
      const response = await secureApp.inject({
        method: "POST",
        url: "/api/auth/register",
        payload: {
          email: "secure@example.com",
          password: "a-very-long-password",
          inviteCode,
        },
      });

      assert.equal(response.statusCode, 201);
      assert.match(response.headers["set-cookie"]?.toString() ?? "", /Secure/i);
      assert.match(
        response.headers["set-cookie"]?.toString() ?? "",
        /SameSite=None/i,
      );
      assert.match(
        response.headers["set-cookie"]?.toString() ?? "",
        /Partitioned/i,
      );
    } finally {
      await secureApp.close();
    }
  });

  it("authenticates with the password and rejects incorrect passwords", async () => {
    const validLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: "student@example.com",
        password: "a-very-long-password",
      },
    });

    assert.equal(validLogin.statusCode, 200);
    assert.ok(validLogin.json<{ accessToken: string }>().accessToken);
    assert.match(
      validLogin.headers["set-cookie"]?.toString() ?? "",
      /HttpOnly/i,
    );

    const invalidLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        email: "student@example.com",
        password: "a-different-long-password",
      },
    });
    assert.equal(invalidLogin.statusCode, 401);
    assert.deepEqual(invalidLogin.json(), {
      error: "E-mail ou senha incorretos.",
    });
  });

  it("rejects passwords that are shorter than the minimum", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: "other@example.com",
        password: "short",
        inviteCode,
      },
    });
    assert.equal(response.statusCode, 400);
  });

  it("does not create another account for an existing email", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email: "student@example.com",
        password: "a-different-long-password",
        inviteCode,
      },
    });

    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json(), {
      error: "Não foi possível criar essa conta.",
    });
  });

  it("limits repeated login attempts despite a forged forwarded IP", async () => {
    const limitedApp = await buildApp({
      webOrigin,
      jwtSecret: "a-test-secret-that-is-long-enough-for-hs256",
      inviteCode,
      authRateLimitMax: 1,
      userStore: new MemoryUserStore(),
      contentStore: new MemoryContentStore(),
      questionStore: new MemoryQuestionStore(),
    });
    await limitedApp.ready();

    try {
      const payload = {
        email: "student@example.com",
        password: "a-very-long-password",
      };
      const first = await limitedApp.inject({
        method: "POST",
        url: "/api/auth/login",
        payload,
      });
      const second = await limitedApp.inject({
        method: "POST",
        url: "/api/auth/login",
        payload,
        headers: { "x-forwarded-for": "203.0.113.42" },
      });

      assert.equal(first.statusCode, 401);
      assert.equal(second.statusCode, 429);
    } finally {
      await limitedApp.close();
    }
  });

  it("rejects malformed bearer tokens", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: "Bearer not-a-valid-token" },
    });

    assert.equal(response.statusCode, 401);
  });
});

describe("study content API", () => {
  before(async () => {
    await contentApp.ready();
  });

  after(async () => {
    await contentApp.close();
  });

  async function register(email: string): Promise<string> {
    const response = await contentApp.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        email,
        password: "a-very-long-password",
        inviteCode,
      },
    });
    assert.equal(response.statusCode, 201);
    return response.json<{ accessToken: string }>().accessToken;
  }

  it("creates and activates per-user contests and scopes API requests", async () => {
    const token = await register("contest-owner@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const initial = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers,
    });

    assert.equal(initial.statusCode, 200);
    const initialList = initial.json<ContestList>();
    assert.equal(initialList.contests.length, 1);
    assert.equal(initialList.contests[0]?.name, "UFC — Pré-edital");
    assert.equal(initialList.activeContestId, initialList.contests[0]?.id);

    const created = await contentApp.inject({
      method: "POST",
      url: "/api/contests",
      headers,
      payload: { name: "Edital UFC" },
    });
    assert.equal(created.statusCode, 201);
    const contest = created.json<Contest>();
    const activeAfterCreation = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers,
    });
    assert.equal(
      activeAfterCreation.json<ContestList>().activeContestId,
      contest.id,
    );
    const duplicate = await contentApp.inject({
      method: "POST",
      url: "/api/contests",
      headers,
      payload: { name: " edital ufc " },
    });
    assert.equal(duplicate.statusCode, 409);

    const activateDefault = await contentApp.inject({
      method: "PATCH",
      url: "/api/contests/active",
      headers,
      payload: { contestId: initialList.activeContestId },
    });
    assert.equal(activateDefault.statusCode, 200);
    assert.equal(
      activateDefault.json<{ activeContestId: string }>().activeContestId,
      initialList.activeContestId,
    );

    const selectedContent = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers: { ...headers, "x-contest-id": contest.id },
    });
    assert.equal(selectedContent.statusCode, 200);
    assert.equal(content.listedContestIds.at(-1), contest.id);

    const otherToken = await register("another-contest-owner@example.com");
    const otherContests = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers: { authorization: `Bearer ${otherToken}` },
    });
    const foreignContestId = otherContests.json<ContestList>().activeContestId;
    const invalidSelection = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers: { ...headers, "x-contest-id": foreignContestId },
    });
    assert.equal(invalidSelection.statusCode, 403);
    const foreignUpdate = await contentApp.inject({
      method: "PATCH",
      url: `/api/contests/${foreignContestId}`,
      headers,
      payload: { name: "Concurso de outra conta" },
    });
    assert.equal(foreignUpdate.statusCode, 409);
    const foreignDelete = await contentApp.inject({
      method: "DELETE",
      url: `/api/contests/${foreignContestId}`,
      headers,
    });
    assert.equal(foreignDelete.statusCode, 404);
  });

  it("updates contest deadlines and protects the final contest from deletion", async () => {
    const token = await register("contest-management@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const initial = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers,
    });
    const defaultContest = initial.json<ContestList>().contests[0]!;
    const created = await contentApp.inject({
      method: "POST",
      url: "/api/contests",
      headers,
      payload: { name: "Edital de exemplo" },
    });
    const contest = created.json<Contest>();

    const updated = await contentApp.inject({
      method: "PATCH",
      url: `/api/contests/${contest.id}`,
      headers,
      payload: {
        name: "Edital UFC 2026",
        registrationDeadline: "2026-03-12",
        examDate: "2026-04-19",
      },
    });
    assert.equal(updated.statusCode, 200);
    assert.deepEqual(
      {
        name: updated.json<Contest>().name,
        registrationDeadline: updated.json<Contest>().registrationDeadline,
        examDate: updated.json<Contest>().examDate,
      },
      {
        name: "Edital UFC 2026",
        registrationDeadline: "2026-03-12",
        examDate: "2026-04-19",
      },
    );

    const invalidDate = await contentApp.inject({
      method: "PATCH",
      url: `/api/contests/${contest.id}`,
      headers,
      payload: { examDate: "2026-02-31" },
    });
    assert.equal(invalidDate.statusCode, 400);

    const removed = await contentApp.inject({
      method: "DELETE",
      url: `/api/contests/${defaultContest.id}`,
      headers,
    });
    assert.equal(removed.statusCode, 200);
    const remaining = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers,
    });
    assert.deepEqual(
      remaining.json<ContestList>().contests.map((item) => item.id),
      [contest.id],
    );

    const lastContest = await contentApp.inject({
      method: "DELETE",
      url: `/api/contests/${contest.id}`,
      headers,
    });
    assert.equal(lastContest.statusCode, 409);
  });

  it("imports a custom matrix and copies content without creating duplicates", async () => {
    const token = await register("contest-import@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const initial = await contentApp.inject({
      method: "GET",
      url: "/api/contests",
      headers,
    });
    const sourceContestId = initial.json<ContestList>().activeContestId;
    const created = await contentApp.inject({
      method: "POST",
      url: "/api/contests",
      headers,
      payload: { name: "Concurso de destino" },
    });
    const targetContestId = created.json<Contest>().id;

    const generated = await contentApp.inject({
      method: "POST",
      url: `/api/contests/${sourceContestId}/generate-matrix`,
      headers,
      payload: {
        syllabus:
          "Conteúdo programático completo do edital para Direito Administrativo.",
      },
    });
    assert.equal(generated.statusCode, 200);
    assert.equal(generated.json<{ model: string }>().model, "qwen3:8b");
    assert.deepEqual(localRagRequests.at(-1), {
      path: "/matrix/generate",
      body: {
        syllabus:
          "Conteúdo programático completo do edital para Direito Administrativo.",
      },
    });

    const matrix = {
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
    const imported = await contentApp.inject({
      method: "POST",
      url: `/api/contests/${sourceContestId}/import-matrix`,
      headers,
      payload: matrix,
    });
    assert.equal(imported.statusCode, 200);
    assert.equal(imported.json<{ topicsCreated: number }>().topicsCreated, 1);
    const repeated = await contentApp.inject({
      method: "POST",
      url: `/api/contests/${sourceContestId}/import-matrix`,
      headers,
      payload: matrix,
    });
    assert.equal(repeated.json<{ topicsCreated: number }>().topicsCreated, 0);

    const userResponse = await contentApp.inject({
      method: "GET",
      url: "/api/auth/me",
      headers,
    });
    const userId = userResponse.json<{ user: { id: string } }>().user.id;
    const sourceContent = await content.listContent(userId, sourceContestId);
    const sourceSubject = sourceContent.subjects[0]!;
    const sourceTopic = sourceContent.topics[0]!;
    await content.createMaterial(
      userId,
      sourceSubject.id,
      {
        topicId: sourceTopic.id,
        title: "Resumo dos atos",
        type: "document",
        url: "",
        text: "Resumo de estudo.",
        professor: "",
        thumbnailUrl: "",
      },
      sourceContestId,
    );

    const copied = await contentApp.inject({
      method: "POST",
      url: `/api/contests/${targetContestId}/import-content`,
      headers,
      payload: { sourceContestId },
    });
    assert.equal(copied.statusCode, 200);
    assert.deepEqual(copied.json(), {
      subjectsCreated: 1,
      topicsCreated: 1,
      materialsCreated: 1,
    });
    const copiedAgain = await contentApp.inject({
      method: "POST",
      url: `/api/contests/${targetContestId}/import-content`,
      headers,
      payload: { sourceContestId },
    });
    assert.deepEqual(copiedAgain.json(), {
      subjectsCreated: 0,
      topicsCreated: 0,
      materialsCreated: 0,
    });
    const targetContent = await content.listContent(userId, targetContestId);
    assert.equal(targetContent.subjects.length, 1);
    assert.equal(targetContent.topics.length, 1);
    assert.equal(targetContent.materials.length, 1);
    assert.equal(
      targetContent.materials[0]?.topicId,
      targetContent.topics[0]?.id,
    );
  });

  it("validates access, persists content, filters by owner, and cascades confirmed deletes", async () => {
    const unauthenticated = await contentApp.inject({
      method: "GET",
      url: "/api/content",
    });

    it("searches, indexes, and generates topic-scoped study material through the local worker", async () => {
      const token = await register("rag-owner@example.com");
      const headers = { authorization: `Bearer ${token}` };
      const subjectResponse = await contentApp.inject({
        method: "POST",
        url: "/api/subjects",
        headers,
        payload: { name: "Banco de Dados" },
      });
      const subject = subjectResponse.json<{ id: string }>();
      const topicResponse = await contentApp.inject({
        method: "POST",
        url: `/api/subjects/${subject.id}/topics`,
        headers,
        payload: { name: "Normalização" },
      });
      const topic = topicResponse.json<{ id: string }>();

      const futureReviewAt = new Date(
        Date.now() + 5 * 24 * 60 * 60 * 1000,
      ).toISOString();
      const scheduledReview = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/review-schedule`,
        headers,
        payload: { dueAt: futureReviewAt },
      });
      assert.equal(scheduledReview.statusCode, 200);
      assert.equal(
        scheduledReview.json<{ status: string }>().status,
        "studied",
      );

      const emptyIndexResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/index`,
        headers,
      });
      assert.equal(emptyIndexResponse.statusCode, 200);
      assert.deepEqual(localRagRequests.at(-1)?.body.documents, []);

      const manualMaterialResponse = await contentApp.inject({
        method: "POST",
        url: `/api/subjects/${subject.id}/materials`,
        headers,
        payload: {
          topicId: topic.id,
          title: "Decreto anexado",
          type: "law",
          url: "https://example.com/decreto.pdf",
          text: "",
        },
      });
      assert.equal(manualMaterialResponse.statusCode, 201);
      const manualMaterial = manualMaterialResponse.json<{ id: string }>();

      const searchResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/search`,
        headers,
        payload: { query: "formas normais" },
      });
      assert.equal(searchResponse.statusCode, 200);
      const discovered = searchResponse.json<{
        sources: { id: string; title: string; url: string }[];
      }>();
      assert.equal(discovered.sources.length, 1);
      assert.equal(discovered.sources[0]?.url, "https://example.com/rag");
      assert.match(
        String(localRagRequests.at(-1)?.body.query),
        /Banco de Dados Normalização formas normais/,
      );
      const invalidSearchResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/search`,
        headers,
        payload: { query: "fonte sem link" },
      });
      assert.equal(invalidSearchResponse.statusCode, 502);

      await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/search`,
        headers,
        payload: { query: "formas normais" },
      });
      const savedContent = await contentApp.inject({
        method: "GET",
        url: "/api/content",
        headers,
      });
      const materials = savedContent.json<{ materials: { id: string }[] }>()
        .materials;
      assert.equal(materials.length, 2);
      assert.ok(
        materials.some((material) => material.id === manualMaterial.id),
      );
      assert.ok(
        materials.some((material) => material.id === discovered.sources[0]?.id),
      );

      const indexResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/index`,
        headers,
      });
      assert.equal(indexResponse.statusCode, 200);
      assert.equal(
        indexResponse.json<{ indexedChunks: number }>().indexedChunks,
        2,
      );
      const indexRequest = localRagRequests.at(-1);
      assert.equal(indexRequest?.path, "/index");
      assert.match(String(indexRequest?.body.userId), /^user-/);
      const indexedDocuments = indexRequest?.body.documents as {
        materialId: string;
        url: string;
        text: string;
      }[];
      assert.ok(
        indexedDocuments.some(
          (document) => document.materialId === discovered.sources[0]?.id,
        ),
      );
      assert.ok(
        indexedDocuments.some(
          (document) =>
            document.materialId === manualMaterial.id &&
            document.url === "https://example.com/decreto.pdf" &&
            document.text === "",
        ),
      );

      const requestTimeouts: number[] = [];
      const originalTimeout = AbortSignal.timeout;
      AbortSignal.timeout = (milliseconds) => {
        requestTimeouts.push(milliseconds);
        return originalTimeout(milliseconds);
      };
      try {
        const chatResponse = await contentApp.inject({
          method: "POST",
          url: `/api/topics/${topic.id}/ai/chat`,
          headers,
          payload: { question: "Explique normalização." },
        });
        assert.equal(chatResponse.statusCode, 200);
        assert.match(
          chatResponse.json<{ answer: string }>().answer,
          /RAG recupera fontes/,
        );
        assert.equal(
          chatResponse.json<{ model: string }>().model,
          "gemini-3.8-flash",
        );
        assert.deepEqual(localRagRequests.at(-1)?.body.materialIds, [
          manualMaterial.id,
          discovered.sources[0]?.id,
        ]);
      } finally {
        AbortSignal.timeout = originalTimeout;
      }
      assert.deepEqual(requestTimeouts, [660_000]);

      const flashcardsResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material`,
        headers,
        payload: { prompt: "Formas normais", mode: "flashcards" },
      });
      assert.equal(flashcardsResponse.statusCode, 200, flashcardsResponse.body);
      assert.equal(
        flashcardsResponse.json<{ cards: unknown[] }>().cards.length,
        1,
      );
      assert.equal(
        flashcardsResponse.json<{ model: string }>().model,
        "gemini-3.8-flash",
      );
      const mindmapResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material`,
        headers,
        payload: { prompt: "Formas normais", mode: "mindmap" },
      });
      assert.equal(mindmapResponse.statusCode, 200);
      assert.match(
        mindmapResponse.json<{ mermaidCode: string }>().mermaidCode,
        /^mindmap/,
      );
      const streamedMapResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material/stream`,
        headers: { ...headers, origin: webOrigin },
        payload: { prompt: "Formas normais", mode: "mindmap" },
      });
      assert.equal(streamedMapResponse.statusCode, 200);
      assert.equal(
        streamedMapResponse.headers["access-control-allow-origin"],
        webOrigin,
      );
      assert.equal(
        streamedMapResponse.headers["access-control-allow-credentials"],
        "true",
      );
      const streamedMapEvents = streamedMapResponse.body
        .split("\n")
        .filter(Boolean)
        .map((event) => JSON.parse(event) as Record<string, unknown>);
      assert.deepEqual(
        streamedMapEvents.map((event) => event.type),
        ["progress", "result"],
      );
      const streamResult = streamedMapEvents[1]?.result as {
        model: string;
        sources: { title: string; url: string; text: string }[];
        usage: {
          promptTokens: number;
          outputTokens: number;
          totalTokens: number;
        };
      };
      assert.equal(streamResult.usage.totalTokens, 50);
      assert.equal(streamResult.model, "gemini-3.8-flash");
      assert.deepEqual(streamResult.sources, [
        { title: "Anotações anexadas", url: "", text: "" },
      ]);

      const generatedResponse = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material`,
        headers,
        payload: { prompt: "Formas normais", mode: "questions" },
      });
      assert.equal(generatedResponse.statusCode, 200);
      const generated = generatedResponse.json<{
        questions: {
          id: string;
          topicId: string;
          statement: string;
          options: string[];
          correctOption: number;
          explanation: string;
          source: { name: string; url: string };
          attempts: unknown[];
        }[];
      }>();
      assert.equal(generated.questions.length, 3);
      assert.ok(generated.questions.every((item) => item.topicId === topic.id));
      assert.ok(
        generated.questions.every(
          (item) =>
            item.source.name === "Gerada pela IA" &&
            item.source.url === "" &&
            item.attempts.length === 0,
        ),
      );

      const attemptResponse = await contentApp.inject({
        method: "POST",
        url: `/api/questions/${generated.questions[0]?.id}/attempts`,
        headers,
        payload: { selectedOption: 1 },
      });
      assert.equal(attemptResponse.statusCode, 200);
      assert.equal(
        attemptResponse.json<{ isCorrect: boolean }>().isCorrect,
        false,
      );
      const listedQuestions = await contentApp.inject({
        method: "GET",
        url: "/api/questions",
        headers,
      });
      const persistedGenerated = listedQuestions
        .json<{ id: string; attempts: { selectedOption: number }[] }[]>()
        .find((item) => item.id === generated.questions[0]?.id);
      assert.equal(persistedGenerated?.attempts[0]?.selectedOption, 1);

      const editableQuestion = generated.questions[1];
      assert.ok(editableQuestion);
      const editedGeneratedQuestion = await contentApp.inject({
        method: "PATCH",
        url: `/api/questions/${editableQuestion.id}`,
        headers,
        payload: {
          topicId: editableQuestion.topicId,
          statement: editableQuestion.statement,
          options: editableQuestion.options,
          correctOption: editableQuestion.correctOption,
          explanation: editableQuestion.explanation,
          source: {
            name: "Gerada pela IA",
            url: "",
            exam: "",
            board: "",
            role: "",
            year: null,
            number: "",
          },
        },
      });
      assert.equal(editedGeneratedQuestion.statusCode, 200);

      const streamedQuestions = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material/stream`,
        headers: { ...headers, origin: webOrigin },
        payload: { prompt: "Formas normais", mode: "questions" },
      });
      const streamedQuestionEvents = streamedQuestions.body
        .split("\n")
        .filter(Boolean)
        .map((event) => JSON.parse(event) as Record<string, unknown>);
      assert.equal(streamedQuestions.statusCode, 200);
      assert.deepEqual(
        streamedQuestionEvents.map((event) => event.type),
        ["progress", "result"],
      );
      const streamedQuestionResult = streamedQuestionEvents[1]?.result as {
        questions: { topicId: string }[];
        duplicatesSkipped: number;
      };
      assert.equal(streamedQuestionResult.questions.length, 1);
      assert.equal(streamedQuestionResult.duplicatesSkipped, 2);
      assert.ok(
        streamedQuestionResult.questions.every(
          (item) => item.topicId === topic.id,
        ),
      );
      assert.ok(
        (localRagRequests.at(-1)?.body.existingQuestions as string[]).includes(
          generated.questions[0]?.statement ?? "",
        ),
      );

      const savedFlashcardArtifact = await contentApp.inject({
        method: "POST",
        url: `/api/subjects/${subject.id}/materials`,
        headers,
        payload: {
          topicId: topic.id,
          title: "Flashcards anteriores",
          type: "document",
          text: 'study-routine-flashcards:v1\n{"version":1,"cards":[{"id":"card-1","question":"O que é RAG?","answer":"Geração aumentada por recuperação."}]}',
        },
      });
      assert.equal(savedFlashcardArtifact.statusCode, 201);
      const artifactId = savedFlashcardArtifact.json<{ id: string }>().id;

      const streamedFlashcards = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/study-material/stream`,
        headers,
        payload: { prompt: "Revisão do tópico", mode: "flashcards" },
      });
      const flashcardEvents = streamedFlashcards.body
        .split("\n")
        .filter(Boolean)
        .map((event) => JSON.parse(event) as Record<string, unknown>);
      const flashcardResult = flashcardEvents[1]?.result as {
        cards: { question: string }[];
        duplicatesSkipped: number;
      };
      assert.equal(flashcardResult.cards.length, 1);
      assert.equal(flashcardResult.duplicatesSkipped, 1);
      const flashcardRequest = localRagRequests.at(-1)?.body;
      assert.ok(
        (flashcardRequest?.existingFlashcards as string[]).includes(
          "O que é RAG?",
        ),
      );
      assert.ok(
        !(flashcardRequest?.materialIds as string[]).includes(artifactId),
      );

      const otherToken = await register("rag-other-owner@example.com");
      const requestCount = localRagRequests.length;
      const forbiddenTopic = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/ai/chat`,
        headers: { authorization: `Bearer ${otherToken}` },
        payload: { question: "Pergunta de outro usuário." },
      });
      assert.equal(forbiddenTopic.statusCode, 404);
      const forbiddenAttempt = await contentApp.inject({
        method: "POST",
        url: `/api/questions/${generated.questions[0]?.id}/attempts`,
        headers: { authorization: `Bearer ${otherToken}` },
        payload: { selectedOption: 0 },
      });
      assert.equal(forbiddenAttempt.statusCode, 404);
      assert.equal(localRagRequests.length, requestCount);
    });
    assert.equal(unauthenticated.statusCode, 401);

    const ownerToken = await register("content-owner@example.com");
    const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
    const createdSubject = await contentApp.inject({
      method: "POST",
      url: "/api/subjects",
      headers: ownerHeaders,
      payload: { name: "Direito Constitucional", description: "Base legal" },
    });
    assert.equal(createdSubject.statusCode, 201);
    const subject = createdSubject.json<{ id: string; archived: boolean }>();
    assert.equal(subject.archived, false);

    const createdTopic = await contentApp.inject({
      method: "POST",
      url: `/api/subjects/${subject.id}/topics`,
      headers: ownerHeaders,
      payload: { name: "Princípios", status: "in_progress" },
    });
    assert.equal(createdTopic.statusCode, 201);
    const topic = createdTopic.json<{ id: string; status: string }>();
    assert.equal(topic.status, "in_progress");

    const savedNote = await contentApp.inject({
      method: "PATCH",
      url: `/api/topics/${topic.id}`,
      headers: ownerHeaders,
      payload: { notes: "Revisar o princípio da legalidade." },
    });
    assert.equal(
      savedNote.json<{ notes: string }>().notes,
      "Revisar o princípio da legalidade.",
    );

    const createdMaterial = await contentApp.inject({
      method: "POST",
      url: `/api/subjects/${subject.id}/materials`,
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        title: "Aula de princípios",
        type: "video",
        url: "https://example.com/aula",
        professor: "Professora Ana",
        thumbnailUrl: "https://example.com/aula.jpg",
      },
    });
    assert.equal(createdMaterial.statusCode, 201);
    assert.equal(
      createdMaterial.json<{ professor: string }>().professor,
      "Professora Ana",
    );
    assert.equal(
      createdMaterial.json<{ thumbnailUrl: string }>().thumbnailUrl,
      "https://example.com/aula.jpg",
    );

    const createdLaw = await contentApp.inject({
      method: "POST",
      url: `/api/subjects/${subject.id}/materials`,
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        title: "Constituição Federal",
        type: "law",
        url: "https://www.planalto.gov.br/",
      },
    });
    assert.equal(createdLaw.statusCode, 201);
    assert.equal(createdLaw.json<{ type: string }>().type, "law");

    const createdQuestion = await contentApp.inject({
      method: "POST",
      url: "/api/questions",
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        statement: "Qual princípio exige atuação conforme a lei?",
        options: ["Legalidade", "Publicidade"],
        correctOption: 0,
        explanation:
          "A Administração Pública se submete ao princípio da legalidade.",
        source: {
          name: "QConcursos",
          url: "https://www.qconcursos.com/questoes-de-concursos/questoes/1",
          exam: "Concurso de teste",
          board: "Banca de teste",
          role: "Técnico de TI",
          year: 2024,
          number: "1",
        },
      },
    });
    assert.equal(createdQuestion.statusCode, 201);
    const question = createdQuestion.json<{
      id: string;
      correctOption: number;
      source: { name: string };
    }>();
    assert.equal(question.correctOption, 0);
    assert.equal(question.source.name, "QConcursos");

    const invalidQuestion = await contentApp.inject({
      method: "POST",
      url: "/api/questions",
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        statement: "Questão sem fonte segura",
        options: ["A", "B"],
        correctOption: 1,
        source: { name: "Fonte inválida", url: "javascript:alert(1)" },
      },
    });
    assert.equal(invalidQuestion.statusCode, 400);
    const missingSourceUrl = await contentApp.inject({
      method: "POST",
      url: "/api/questions",
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        statement: "Questão manual sem link de fonte",
        options: ["A", "B"],
        correctOption: 1,
        source: { name: "Fonte manual", url: "" },
      },
    });
    assert.equal(missingSourceUrl.statusCode, 400);

    const updatedQuestion = await contentApp.inject({
      method: "PATCH",
      url: `/api/questions/${question.id}`,
      headers: ownerHeaders,
      payload: {
        topicId: topic.id,
        statement: "Qual princípio exige atuação conforme a lei?",
        options: ["Legalidade", "Publicidade"],
        correctOption: 0,
        explanation: "Explicação revisada.",
        source: {
          name: "QConcursos",
          url: "https://www.qconcursos.com/questoes-de-concursos/questoes/1",
          exam: "Concurso de teste",
          board: "Banca de teste",
          role: "Técnico de TI",
          year: 2024,
          number: "1",
        },
        status: "outdated",
        statusNote: "Referência legal precisa de revisão.",
      },
    });
    assert.equal(updatedQuestion.statusCode, 200);
    assert.equal(updatedQuestion.json<{ status: string }>().status, "outdated");

    const unsafeMaterial = await contentApp.inject({
      method: "POST",
      url: `/api/subjects/${subject.id}/materials`,
      headers: ownerHeaders,
      payload: {
        title: "Link inseguro",
        type: "other",
        url: "javascript:alert(1)",
      },
    });
    assert.equal(unsafeMaterial.statusCode, 400);

    const otherToken = await register("another-owner@example.com");
    const otherHeaders = { authorization: `Bearer ${otherToken}` };
    const otherContent = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers: otherHeaders,
    });
    assert.deepEqual(otherContent.json(), {
      subjects: [],
      topics: [],
      materials: [],
    });
    const otherQuestions = await contentApp.inject({
      method: "GET",
      url: "/api/questions",
      headers: otherHeaders,
    });
    assert.deepEqual(otherQuestions.json(), []);
    const crossAccountUpdate = await contentApp.inject({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      headers: otherHeaders,
      payload: { name: "Acesso indevido" },
    });
    assert.equal(crossAccountUpdate.statusCode, 404);

    const archived = await contentApp.inject({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      headers: ownerHeaders,
      payload: { archived: true },
    });
    assert.equal(archived.json<{ archived: boolean }>().archived, true);
    const reactivated = await contentApp.inject({
      method: "PATCH",
      url: `/api/subjects/${subject.id}`,
      headers: ownerHeaders,
      payload: { archived: false },
    });
    assert.equal(reactivated.json<{ archived: boolean }>().archived, false);

    const snapshot = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers: ownerHeaders,
    });
    const snapshotBody = snapshot.json<{
      subjects: unknown[];
      topics: { notes: string }[];
      materials: unknown[];
    }>();
    assert.equal(snapshotBody.subjects.length, 1);
    assert.equal(
      snapshotBody.topics[0]?.notes,
      "Revisar o princípio da legalidade.",
    );
    assert.equal(snapshotBody.materials.length, 2);

    const deleted = await contentApp.inject({
      method: "DELETE",
      url: `/api/subjects/${subject.id}`,
      headers: ownerHeaders,
    });
    assert.deepEqual(deleted.json(), {
      deleted: true,
      topics: 1,
      materials: 2,
    });
    const remainingQuestions = await contentApp.inject({
      method: "GET",
      url: "/api/questions",
      headers: ownerHeaders,
    });
    assert.deepEqual(remainingQuestions.json(), []);
  });

  it("imports the traceable study matrix idempotently for the authenticated account", async () => {
    const token = await register("matrix-owner@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const first = await contentApp.inject({
      method: "POST",
      url: "/api/content/import-matrix",
      headers,
    });
    assert.equal(first.statusCode, 200);
    const firstResult = first.json<{
      subjectsCreated: number;
      topicsCreated: number;
      materialsCreated: number;
      subjectsInMatrix: number;
      topicsInMatrix: number;
    }>();
    assert.equal(firstResult.subjectsInMatrix, 11);
    assert.equal(firstResult.topicsInMatrix, 109);
    assert.equal(firstResult.subjectsCreated, firstResult.subjectsInMatrix);
    assert.equal(firstResult.topicsCreated, firstResult.topicsInMatrix);
    assert.ok(firstResult.materialsCreated >= firstResult.subjectsInMatrix);

    const importedQuestions = await contentApp.inject({
      method: "POST",
      url: "/api/questions/import-ufc-governance",
      headers,
    });
    assert.equal(importedQuestions.statusCode, 200);
    assert.deepEqual(importedQuestions.json(), {
      createdCount: 30,
      existingCount: 0,
      totalCount: 30,
    });
    const importedQuestionList = await contentApp.inject({
      method: "GET",
      url: "/api/questions",
      headers,
    });
    const ufcQuestions = importedQuestionList.json<
      {
        topicId: string;
        statement: string;
        options: string[];
        correctOption: number;
        source: { name: string; number: string };
      }[]
    >();
    assert.equal(ufcQuestions.length, 30);
    assert.ok(
      ufcQuestions.every(
        (question) =>
          question.source.name ===
            "Questões autorais — temas da prova UFC/FCPC 2025" &&
          question.source.number.includes("adaptação autoral") &&
          question.options.length === 5 &&
          question.correctOption >= 0 &&
          question.correctOption < question.options.length,
      ),
    );
    const adaptedQuestions = ufcQuestions
      .filter((question) => question.source.number.startsWith("Questão "))
      .sort((left, right) => {
        const leftNumber = Number(left.source.number.match(/\d+/)?.[0]);
        const rightNumber = Number(right.source.number.match(/\d+/)?.[0]);
        return leftNumber - rightNumber;
      });
    assert.deepEqual(
      adaptedQuestions.map((question) => question.correctOption),
      [0, 1, 3, 0, 3, 0, 1, 2, 1, 3, 0, 1, 3, 2, 2, 2, 1, 0, 3, 2],
    );
    const repeatedQuestionImport = await contentApp.inject({
      method: "POST",
      url: "/api/questions/import-ufc-governance",
      headers,
    });
    assert.deepEqual(repeatedQuestionImport.json(), {
      createdCount: 0,
      existingCount: 30,
      totalCount: 30,
    });

    const snapshot = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers,
    });
    const importedContent = snapshot.json<{
      subjects: { id: string; name: string; description: string }[];
      topics: { subjectId: string; name: string; description: string }[];
      materials: { subjectId: string; url: string }[];
    }>();
    assert.equal(importedContent.subjects.length, 11);
    assert.equal(importedContent.topics.length, 109);
    const backEnd = importedContent.subjects.find(
      (subject) => subject.name === "Desenvolvimento Back-End",
    );
    const frontEnd = importedContent.subjects.find(
      (subject) => subject.name === "Desenvolvimento Front-End e UX",
    );
    const dataScience = importedContent.subjects.find(
      (subject) => subject.name === "Ciência de Dados e Estatística",
    );
    assert.ok(backEnd);
    assert.ok(frontEnd);
    assert.ok(dataScience);
    assert.ok(
      importedContent.topics.some(
        (topic) =>
          topic.subjectId === backEnd.id &&
          topic.name === "Frameworks Back-End, JVM e especificações JEE" &&
          /Spring Boot/.test(topic.description),
      ),
    );
    assert.ok(
      importedContent.topics.some(
        (topic) =>
          topic.subjectId === frontEnd.id &&
          topic.name === "Tecnologias Web, frameworks e aplicações SPA/PWA" &&
          /Angular/.test(topic.description),
      ),
    );
    assert.ok(
      importedContent.topics.some(
        (topic) =>
          topic.subjectId === dataScience.id &&
          topic.name === "Estatística descritiva e inferencial" &&
          /testes de hipóteses paramétricos e não paramétricos/.test(
            topic.description,
          ),
      ),
    );
    const portuguese = importedContent.subjects.find(
      (subject) => subject.name === "Língua Portuguesa",
    );
    const legislation = importedContent.subjects.find(
      (subject) => subject.name === "Legislação",
    );
    assert.ok(portuguese);
    assert.ok(legislation);
    assert.match(portuguese.description, /10 questões/);
    assert.match(legislation.description, /10 questões/);
    const portugueseTopics = importedContent.topics.filter(
      (topic) => topic.subjectId === portuguese.id,
    );
    const legislationTopics = importedContent.topics.filter(
      (topic) => topic.subjectId === legislation.id,
    );
    assert.equal(portugueseTopics.length, 9);
    assert.equal(legislationTopics.length, 16);
    assert.ok(
      portugueseTopics.some(
        (topic) =>
          topic.name === "Sintaxe" &&
          /concordância verbal e nominal/i.test(topic.description),
      ),
    );
    assert.ok(
      legislationTopics.some(
        (topic) =>
          topic.name.includes("8.112/1990") &&
          topic.description.includes("processo administrativo disciplinar"),
      ),
    );
    assert.ok(
      legislationTopics.some((topic) => topic.name.includes("12.965/2014")),
    );
    assert.ok(
      legislationTopics.some(
        (topic) =>
          topic.name === "LAI: transparência, prazos e recursos" &&
          /transparência ativa e passiva/.test(topic.description),
      ),
    );
    assert.ok(
      importedContent.materials.some(
        (material) =>
          material.subjectId === portuguese.id &&
          material.url.includes("EDITAL-No-1-UFC-DE-30-DE-SETEMBRO"),
      ),
    );
    assert.ok(
      importedContent.materials.some(
        (material) =>
          material.subjectId === legislation.id &&
          material.url.includes("EDITAL-No-1-UFC-DE-30-DE-SETEMBRO"),
      ),
    );

    const second = await contentApp.inject({
      method: "POST",
      url: "/api/content/import-matrix",
      headers,
    });
    assert.deepEqual(second.json(), {
      subjectsCreated: 0,
      topicsCreated: 0,
      materialsCreated: 0,
      subjectsInMatrix: firstResult.subjectsInMatrix,
      topicsInMatrix: firstResult.topicsInMatrix,
    });
  });

  it("deletes selected or all weekly sessions only from the active plan", async () => {
    const token = await register("bulk-session-owner@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const subjectResponse = await contentApp.inject({
      method: "POST",
      url: "/api/subjects",
      headers,
      payload: { name: "Matemática", description: "" },
    });
    const subject = subjectResponse.json<{ id: string }>();
    const topicResponse = await contentApp.inject({
      method: "POST",
      url: `/api/subjects/${subject.id}/topics`,
      headers,
      payload: { name: "Álgebra" },
    });
    const topic = topicResponse.json<{ id: string }>();
    const today = new Date().toISOString().slice(0, 10);
    const previousWeek = new Date(
      Date.parse(`${today}T00:00:00.000Z`) - 7 * 24 * 60 * 60 * 1000,
    )
      .toISOString()
      .slice(0, 10);

    async function addSession(date: string): Promise<string> {
      const response = await contentApp.inject({
        method: "POST",
        url: `/api/topics/${topic.id}/sessions`,
        headers,
        payload: { kind: "study", date, durationMinutes: 10 },
      });
      assert.equal(response.statusCode, 201);
      return response.json<{ session: { id: string } }>().session.id;
    }

    const defaultPlanSessionId = await addSession(today);
    const createdPlan = await contentApp.inject({
      method: "POST",
      url: "/api/planning/plans",
      headers,
      payload: { name: "Plano de Matemática", topicIds: [topic.id] },
    });
    assert.equal(createdPlan.statusCode, 201);
    const selectedSessionId = await addSession(today);
    await addSession(today);
    const previousWeekSessionId = await addSession(previousWeek);

    const cannotDeleteOtherPlanSession = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { sessionIds: [defaultPlanSessionId] },
    });
    assert.equal(cannotDeleteOtherPlanSession.statusCode, 200);
    assert.deepEqual(cannotDeleteOtherPlanSession.json(), { deletedCount: 0 });

    const deleteSelected = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { sessionIds: [selectedSessionId] },
    });
    assert.equal(deleteSelected.statusCode, 200);
    assert.deepEqual(deleteSelected.json(), { deletedCount: 1 });

    const selectedDeletionDidNotReachOtherWeek = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { sessionIds: [previousWeekSessionId] },
    });
    assert.equal(selectedDeletionDidNotReachOtherWeek.statusCode, 200);
    assert.deepEqual(selectedDeletionDidNotReachOtherWeek.json(), {
      deletedCount: 0,
    });

    const deleteAll = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { all: true },
    });
    assert.equal(deleteAll.statusCode, 200);
    assert.deepEqual(deleteAll.json(), { deletedCount: 1 });

    const remainingPlanSessions = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    assert.deepEqual(
      remainingPlanSessions.json<{ sessions: { id: string }[] }>().sessions,
      [],
    );
    const reactivatedDefault = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/plans/default/activate",
      headers,
    });
    assert.equal(reactivatedDefault.statusCode, 200);

    const deleteAllDefault = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { all: true },
    });
    assert.equal(deleteAllDefault.statusCode, 200);
    assert.deepEqual(deleteAllDefault.json(), { deletedCount: 1 });

    const deletePriorWeek = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/sessions",
      headers,
      payload: { sessionIds: [previousWeekSessionId] },
    });
    assert.equal(deletePriorWeek.statusCode, 200);
    assert.deepEqual(deletePriorWeek.json(), { deletedCount: 0 });
  });

  it("validates study preferences, schedules topics, preserves sessions, and flags an infeasible deadline", async () => {
    const token = await register("planning-owner@example.com");
    const headers = { authorization: `Bearer ${token}` };
    const imported = await contentApp.inject({
      method: "POST",
      url: "/api/content/import-matrix",
      headers,
    });
    assert.equal(imported.statusCode, 200);
    const snapshot = await contentApp.inject({
      method: "GET",
      url: "/api/content",
      headers,
    });
    const { topics } = snapshot.json<{
      topics: { id: string; estimatedMinutes: number | null }[];
    }>();
    assert.ok(topics.length > 1);
    const today = new Date().toISOString().slice(0, 10);
    const todayWeekday =
      (new Date(`${today}T00:00:00.000Z`).getUTCDay() + 6) % 7;

    const invalidPreferences = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/preferences",
      headers,
      payload: {
        studyDays: [0, 0],
        minutesPerDay: 15,
        targetDate: null,
      },
    });
    assert.equal(invalidPreferences.statusCode, 400);

    const savedPreferences = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/preferences",
      headers,
      payload: {
        studyDays: [todayWeekday, (todayWeekday + 1) % 7],
        minutesPerDay: 120,
        targetDate: null,
      },
    });
    assert.equal(savedPreferences.statusCode, 200);

    const planningResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const result = planningResponse.json<{
      plan: {
        days: { plannedMinutes: number; capacityMinutes: number }[];
        unscheduledTopics: { topicId: string }[];
        weeklyStudiedMinutes: number;
        deadline: { feasible: boolean } | null;
      };
    }>();
    assert.ok(
      result.plan.days.every(
        (day) => day.plannedMinutes <= day.capacityMinutes,
      ),
    );
    assert.ok(result.plan.unscheduledTopics.length > 0);

    const plannedTopic = result.plan.days
      .flatMap((day) => day.topics)
      .find((topic) => topic.topicId !== topics[0]?.id);
    assert.ok(plannedTopic);
    const study = await contentApp.inject({
      method: "POST",
      url: `/api/topics/${plannedTopic.topicId}/sessions`,
      headers,
      payload: {
        kind: "study",
        date: today,
        durationMinutes: 35,
        notes: "Estudei os conceitos principais.",
      },
    });
    assert.equal(study.statusCode, 201);
    const initialSessionId = study.json<{
      session: { id: string; planId: string };
    }>().session.id;
    assert.equal(
      study.json<{ session: { planId: string } }>().session.planId,
      "default",
    );
    assert.equal(
      study.json<{ topic: { status: string } }>().topic.status,
      "in_progress",
    );

    const adjusted = await contentApp.inject({
      method: "PATCH",
      url: `/api/planning/items/${plannedTopic.topicId}`,
      headers,
      payload: { plannedDate: today },
    });
    assert.equal(adjusted.statusCode, 200);

    const createdPlan = await contentApp.inject({
      method: "POST",
      url: "/api/planning/plans",
      headers,
      payload: {
        name: "Concurso UFC 2027",
        topicIds: [plannedTopic.topicId],
      },
    });
    assert.equal(createdPlan.statusCode, 201);
    const newPlan = createdPlan.json<{
      id: string;
      name: string;
      active: boolean;
      selectedTopicIds: string[] | null;
      preferences: {
        studyDays: number[];
        minutesPerDay: number;
        targetDate: string | null;
      };
    }>();
    assert.equal(newPlan.name, "Concurso UFC 2027");
    assert.equal(newPlan.active, true);
    assert.equal(newPlan.preferences.minutesPerDay, 60);
    assert.deepEqual(newPlan.preferences.studyDays, [0, 1, 2, 3, 4]);
    assert.deepEqual(newPlan.selectedTopicIds, [plannedTopic.topicId]);
    const invalidPlanTopic = await contentApp.inject({
      method: "POST",
      url: "/api/planning/plans",
      headers,
      payload: {
        name: "Plano inválido",
        topicIds: ["not-a-topic-owned-by-this-user"],
      },
    });
    assert.equal(invalidPlanTopic.statusCode, 400);

    const alternatePlanResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const alternatePlan = alternatePlanResponse.json<{
      activePlan: { selectedTopicIds: string[] | null };
      sessions: { id: string }[];
      plan: {
        days: { topics: { topicId: string; manuallyScheduled: boolean }[] }[];
        unscheduledTopics: { topicId: string; manuallyScheduled: boolean }[];
      };
    }>();
    assert.deepEqual(alternatePlan.activePlan.selectedTopicIds, [
      plannedTopic.topicId,
    ]);
    assert.deepEqual(alternatePlan.sessions, []);
    const cannotDeleteOtherPlanSession = await contentApp.inject({
      method: "DELETE",
      url: `/api/planning/sessions/${initialSessionId}`,
      headers,
    });
    assert.equal(cannotDeleteOtherPlanSession.statusCode, 404);
    assert.equal(
      alternatePlan.plan.days.reduce(
        (total, day) => total + day.topics.length,
        0,
      ) + alternatePlan.plan.unscheduledTopics.length,
      1,
    );

    const clearedTopicSelection = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/topics",
      headers,
      payload: { topicIds: [] },
    });
    assert.equal(clearedTopicSelection.statusCode, 200);
    assert.deepEqual(
      clearedTopicSelection.json<{ selectedTopicIds: string[] }>()
        .selectedTopicIds,
      [],
    );
    const emptyPlanResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const emptyPlan = emptyPlanResponse.json<{
      plan: {
        days: { topics: unknown[] }[];
        unscheduledTopics: unknown[];
      };
    }>().plan;
    assert.equal(
      emptyPlan.days.reduce((total, day) => total + day.topics.length, 0) +
        emptyPlan.unscheduledTopics.length,
      0,
    );

    const savedTopicSelection = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/topics",
      headers,
      payload: { topicIds: [plannedTopic.topicId] },
    });
    assert.equal(savedTopicSelection.statusCode, 200);
    assert.deepEqual(
      savedTopicSelection.json<{ selectedTopicIds: string[] }>()
        .selectedTopicIds,
      [plannedTopic.topicId],
    );
    const invalidTopicSelection = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/topics",
      headers,
      payload: { topicIds: ["not-a-topic-owned-by-this-user"] },
    });
    assert.equal(invalidTopicSelection.statusCode, 400);

    const filteredPlanResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const filteredPlan = filteredPlanResponse.json<{
      plan: {
        days: { topics: { topicId: string }[] }[];
        unscheduledTopics: { topicId: string }[];
      };
    }>().plan;
    assert.deepEqual(
      [
        ...filteredPlan.days.flatMap((day) => day.topics),
        ...filteredPlan.unscheduledTopics,
      ].map((topic) => topic.topicId),
      [plannedTopic.topicId],
    );

    const alternateTopic = [
      ...filteredPlan.days.flatMap((day) => day.topics),
      ...filteredPlan.unscheduledTopics,
    ].find((topic) => topic.topicId === plannedTopic.topicId);
    assert.ok(alternateTopic);
    assert.equal(alternateTopic.manuallyScheduled, false);

    const reactivatedOldPlan = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/plans/default/activate",
      headers,
    });
    assert.equal(reactivatedOldPlan.statusCode, 200);
    const originalPlanResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const originalPlan = originalPlanResponse.json<{
      plan: {
        days: { topics: { topicId: string; manuallyScheduled: boolean }[] }[];
      };
    }>();
    const originalTopic = originalPlan.plan.days
      .flatMap((day) => day.topics)
      .find((topic) => topic.topicId === plannedTopic.topicId);
    assert.equal(originalTopic?.manuallyScheduled, true);

    const completedReview = await contentApp.inject({
      method: "POST",
      url: `/api/topics/${plannedTopic.topicId}/sessions`,
      headers,
      payload: {
        kind: "review",
        date: today,
        durationMinutes: 15,
      },
    });
    assert.equal(completedReview.statusCode, 201);
    assert.equal(
      completedReview.json<{ topic: { status: string } }>().topic.status,
      "studied",
    );

    const targetPreferences = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/preferences",
      headers,
      payload: {
        studyDays: [todayWeekday],
        minutesPerDay: 15,
        targetDate: today,
      },
    });
    assert.equal(targetPreferences.statusCode, 200);
    const updatedPlan = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const finalPlan = updatedPlan.json<{
      plan: {
        weeklyStudiedMinutes: number;
        weeklySessionCount: number;
        deadline: { feasible: boolean } | null;
      };
    }>().plan;
    assert.equal(finalPlan.weeklyStudiedMinutes, 50);
    assert.equal(finalPlan.weeklySessionCount, 2);
    assert.equal(finalPlan.deadline?.feasible, false);

    const shortTimedSession = await contentApp.inject({
      method: "POST",
      url: `/api/topics/${plannedTopic.topicId}/sessions`,
      headers,
      payload: {
        kind: "study",
        date: today,
        durationSeconds: 5,
      },
    });
    assert.equal(shortTimedSession.statusCode, 201);
    assert.equal(
      shortTimedSession.json<{ session: { durationMinutes: number } }>().session
        .durationMinutes,
      0,
    );
    assert.equal(
      shortTimedSession.json<{ session: { durationSeconds: number } }>().session
        .durationSeconds,
      5,
    );

    const planAfterShortSession = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const shortSessionPlan = planAfterShortSession.json<{
      plan: { weeklyStudiedMinutes: number; weeklySessionCount: number };
    }>().plan;
    assert.equal(shortSessionPlan.weeklyStudiedMinutes, 50);
    assert.equal(shortSessionPlan.weeklySessionCount, 3);

    const anotherShortSession = await contentApp.inject({
      method: "POST",
      url: `/api/topics/${plannedTopic.topicId}/sessions`,
      headers,
      payload: {
        kind: "study",
        date: today,
        durationSeconds: 55,
      },
    });
    assert.equal(anotherShortSession.statusCode, 201);

    const planAfterAccumulatedSeconds = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const accumulatedPlan = planAfterAccumulatedSeconds.json<{
      plan: { weeklyStudiedMinutes: number; weeklySessionCount: number };
    }>().plan;
    assert.equal(accumulatedPlan.weeklyStudiedMinutes, 51);
    assert.equal(accumulatedPlan.weeklySessionCount, 4);

    const previousPlanning = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const previousPlan = previousPlanning.json<{
      activePlan: {
        id: string;
        name: string;
        selectedTopicIds: string[] | null;
      };
      preferences: {
        studyDays: number[];
        minutesPerDay: number;
        targetDate: string | null;
      };
    }>();
    assert.equal(previousPlan.activePlan.id, "default");
    assert.equal(previousPlan.activePlan.selectedTopicIds, null);

    const activatedNewPlan = await contentApp.inject({
      method: "PATCH",
      url: `/api/planning/plans/${newPlan.id}/activate`,
      headers,
    });
    assert.equal(activatedNewPlan.statusCode, 200);

    const newPlanPreferences = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/preferences",
      headers,
      payload: {
        studyDays: [todayWeekday],
        minutesPerDay: 30,
        targetDate: null,
      },
    });
    assert.equal(newPlanPreferences.statusCode, 200);

    const restoredOldPlan = await contentApp.inject({
      method: "PATCH",
      url: "/api/planning/plans/default/activate",
      headers,
    });
    assert.equal(restoredOldPlan.statusCode, 200);
    const restoredPlanning = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const restored = restoredPlanning.json<{
      plans: { id: string; active: boolean }[];
      activePlan: { id: string };
      preferences: {
        studyDays: number[];
        minutesPerDay: number;
        targetDate: string | null;
      };
      sessions: { id: string }[];
    }>();
    assert.equal(restored.activePlan.id, "default");
    assert.equal(
      restored.preferences.minutesPerDay,
      previousPlan.preferences.minutesPerDay,
    );
    assert.deepEqual(
      restored.preferences.studyDays,
      previousPlan.preferences.studyDays,
    );
    assert.equal(restored.plans.length, 2);
    assert.equal(
      restored.plans.find((plan) => plan.id === "default")?.active,
      true,
    );
    assert.equal(restored.sessions.length, 4);
    assert.ok(restored.sessions.some(({ id }) => id === initialSessionId));

    const deleteSession = await contentApp.inject({
      method: "DELETE",
      url: `/api/planning/sessions/${initialSessionId}`,
      headers,
    });
    assert.equal(deleteSession.statusCode, 200);
    assert.deepEqual(deleteSession.json(), { deleted: true });
    const deleteSessionAgain = await contentApp.inject({
      method: "DELETE",
      url: `/api/planning/sessions/${initialSessionId}`,
      headers,
    });
    assert.equal(deleteSessionAgain.statusCode, 404);
    const afterSessionDeletion = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const deletedSessionPlan = afterSessionDeletion.json<{
      sessions: { id: string }[];
      plan: { weeklyStudiedMinutes: number; weeklySessionCount: number };
    }>();
    assert.equal(deletedSessionPlan.sessions.length, 3);
    assert.equal(deletedSessionPlan.plan.weeklyStudiedMinutes, 16);
    assert.equal(deletedSessionPlan.plan.weeklySessionCount, 3);

    const otherUserToken = await register("other-planning-owner@example.com");
    const inaccessiblePlan = await contentApp.inject({
      method: "PATCH",
      url: `/api/planning/plans/${newPlan.id}/activate`,
      headers: { authorization: `Bearer ${otherUserToken}` },
    });
    assert.equal(inaccessiblePlan.statusCode, 404);

    const protectedDefault = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/plans/default",
      headers,
    });
    assert.equal(protectedDefault.statusCode, 409);

    const inaccessibleDelete = await contentApp.inject({
      method: "DELETE",
      url: `/api/planning/plans/${newPlan.id}`,
      headers: { authorization: `Bearer ${otherUserToken}` },
    });
    assert.equal(inaccessibleDelete.statusCode, 404);

    const activateForDeletion = await contentApp.inject({
      method: "PATCH",
      url: `/api/planning/plans/${newPlan.id}/activate`,
      headers,
    });
    assert.equal(activateForDeletion.statusCode, 200);
    const deleteActivePlan = await contentApp.inject({
      method: "DELETE",
      url: `/api/planning/plans/${newPlan.id}`,
      headers,
    });
    assert.equal(deleteActivePlan.statusCode, 200);
    assert.deepEqual(deleteActivePlan.json(), { deleted: true });

    const afterPlanDeletionResponse = await contentApp.inject({
      method: "GET",
      url: "/api/planning",
      headers,
    });
    const afterPlanDeletion = afterPlanDeletionResponse.json<{
      plans: { id: string; active: boolean }[];
      activePlan: { id: string };
      sessions: { id: string }[];
    }>();
    assert.deepEqual(
      afterPlanDeletion.plans.map(({ id, active }) => ({ id, active })),
      [{ id: "default", active: true }],
    );
    assert.equal(afterPlanDeletion.activePlan.id, "default");
    assert.equal(afterPlanDeletion.sessions.length, 3);

    const lastPlanDeletion = await contentApp.inject({
      method: "DELETE",
      url: "/api/planning/plans/default",
      headers,
    });
    assert.equal(lastPlanDeletion.statusCode, 409);
  });
});
