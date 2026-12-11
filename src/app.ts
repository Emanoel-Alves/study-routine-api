import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  ContentStore,
  Material,
  MaterialInput,
  MaterialType,
  StudyStatus,
  TopicInput,
} from "./content.ts";
import type { ContestStore } from "./contests.ts";
import type { PlanningStore, StudyPreferences } from "./planning.ts";
import { generateWeeklyPlan, startOfWeek } from "./planner.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import {
  UFC_GOVERNANCE_QUESTIONS,
  UFC_GOVERNANCE_QUESTION_SOURCE,
} from "./ufc-governance-questions.ts";
import {
  deduplicateGeneratedFlashcards,
  deduplicateGeneratedQuestions,
  findGeneratedQuestionSource,
  linkGeneratedQuestionCitations,
  validQuestionStatuses,
} from "./questions.ts";
import type {
  QuestionSource,
  QuestionStatus,
  QuestionStore,
  StudyQuestion,
  StudyQuestionInput,
} from "./questions.ts";
import { STUDY_MATRIX, type MatrixSubject } from "./study-matrix.ts";
import type { UserStore } from "./users.ts";
import { LocalRagClient, LocalRagError } from "./local-rag-client.ts";

const localRagChatTimeoutMs = 660_000;
const generatedQuestionSourceName = "Gerada pela IA";
const flashcardSessionPrefix = "study-routine-flashcards:v1\n";
const reviewDeckPrefix = "study-routine-review:v1\n";

interface AppOptions {
  webOrigin?: string;
  jwtSecret?: string;
  inviteCode?: string;
  logger?: boolean;
  userStore: UserStore;
  contentStore: ContentStore;
  planningStore: PlanningStore;
  questionStore: QuestionStore;
  contestStore?: ContestStore;
  localRagClient?: LocalRagClient;
  authRateLimitMax?: number;
  globalRateLimitMax?: number;
  trustProxy?: boolean | string | string[];
}

interface CredentialsBody {
  email: string;
  password: string;
}

interface RegisterBody extends CredentialsBody {
  inviteCode: string;
}

interface SubjectBody {
  name: string;
  description?: string;
}

interface SubjectUpdateBody {
  name?: string;
  description?: string;
  archived?: boolean;
  notes?: string;
}

interface TopicBody {
  name: string;
  description?: string;
  status?: StudyStatus;
  estimatedMinutes?: number | null;
}

interface TopicUpdateBody {
  name?: string;
  description?: string;
  status?: StudyStatus;
  position?: number;
  notes?: string;
  estimatedMinutes?: number | null;
}

interface TopicReviewScheduleBody {
  dueAt: string | null;
}

interface ContestMatrixDraft {
  name: string;
  description: string;
  topics: {
    name: string;
    description: string;
    estimatedMinutes: number;
  }[];
}

interface GeneratedContestMatrix {
  subjects: ContestMatrixDraft[];
  model: string;
}

interface MaterialBody {
  topicId?: string | null;
  title: string;
  type: MaterialType;
  url?: string;
  text?: string;
  professor?: string;
  thumbnailUrl?: string;
}

interface AiSearchBody {
  query: string;
}

interface AiQuestionBody {
  question: string;
}

interface AiGenerationBody {
  prompt: string;
  mode: "flashcards" | "mindmap" | "questions";
}

interface QuestionAttemptBody {
  selectedOption: number;
}

interface PreferencesBody {
  studyDays: number[];
  minutesPerDay: number;
  targetDate: string | null;
}

interface SessionBody {
  kind: "study" | "review";
  date?: string;
  durationMinutes?: number;
  durationSeconds?: number;
  notes?: string;
}

type BulkSessionDeletionBody = { all: true } | { sessionIds: string[] };

interface PlanItemBody {
  plannedDate: string;
}

interface StudyPlanBody {
  name: string;
  topicIds?: string[];
}

interface TopicSelectionBody {
  topicIds: string[];
}

interface QuestionBody {
  topicId: string;
  statement: string;
  options: string[];
  correctOption: number;
  explanation?: string;
  source: QuestionSource;
  status?: QuestionStatus;
  statusNote?: string;
}

interface SessionTokenPayload {
  sub: string;
  email: string;
  tokenUse?: "session";
}

const sessionCookieName = "study_routine_session";
const sessionCookieMaxAgeSeconds = 30 * 24 * 60 * 60;

const credentialsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["email", "password"],
  properties: {
    email: { type: "string", minLength: 3, maxLength: 254 },
    password: { type: "string", minLength: 12, maxLength: 128 },
  },
} as const;

const subjectParamsSchema = {
  type: "object",
  required: ["subjectId"],
  additionalProperties: false,
  properties: { subjectId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const topicParamsSchema = {
  type: "object",
  required: ["topicId"],
  additionalProperties: false,
  properties: { topicId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const materialParamsSchema = {
  type: "object",
  required: ["materialId"],
  additionalProperties: false,
  properties: { materialId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const questionParamsSchema = {
  type: "object",
  required: ["questionId"],
  additionalProperties: false,
  properties: { questionId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const studyPlanParamsSchema = {
  type: "object",
  required: ["planId"],
  additionalProperties: false,
  properties: { planId: { type: "string", minLength: 1, maxLength: 64 } },
} as const;

const sessionParamsSchema = {
  type: "object",
  required: ["sessionId"],
  additionalProperties: false,
  properties: { sessionId: { type: "string", pattern: "^[a-fA-F0-9]{24}$" } },
} as const;

const studyStatuses = [
  "not_started",
  "in_progress",
  "studied",
  "review_pending",
] as const;
const materialTypes = [
  "video",
  "law",
  "book",
  "article",
  "questions",
  "document",
  "other",
] as const;
const weekdays = [0, 1, 2, 3, 4, 5, 6] as const;

function safeEqual(first: string, second: string): boolean {
  const firstBytes = Buffer.from(first);
  const secondBytes = Buffer.from(second);

  return (
    firstBytes.length === secondBytes.length &&
    timingSafeEqual(firstBytes, secondBytes)
  );
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function validEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      url.username.length === 0 &&
      url.password.length === 0
    );
  } catch {
    return false;
  }
}

function validDateString(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`)) &&
    new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value
  );
}

function nextReviewDate(date = new Date()): Date {
  return new Date(date.getTime() + 7 * 24 * 60 * 60 * 1000);
}

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("pt-BR");
}

function validateGeneratedContestMatrix(
  value: unknown,
): GeneratedContestMatrix {
  if (
    typeof value !== "object" ||
    value === null ||
    !("model" in value) ||
    typeof value.model !== "string" ||
    value.model.length === 0 ||
    value.model.length > 100 ||
    !("subjects" in value) ||
    !Array.isArray(value.subjects) ||
    value.subjects.length === 0 ||
    value.subjects.length > 80
  ) {
    throw new LocalRagError(
      "O worker retornou uma prévia de matriz inválida.",
      502,
    );
  }
  let topicCount = 0;
  const subjects: ContestMatrixDraft[] = [];
  for (const subject of value.subjects) {
    if (
      typeof subject !== "object" ||
      subject === null ||
      !("name" in subject) ||
      typeof subject.name !== "string" ||
      subject.name.trim().length === 0 ||
      subject.name.length > 200 ||
      !("description" in subject) ||
      typeof subject.description !== "string" ||
      subject.description.length > 1200 ||
      !("topics" in subject) ||
      !Array.isArray(subject.topics)
    ) {
      throw new LocalRagError(
        "O worker retornou uma disciplina inválida.",
        502,
      );
    }
    const topics: ContestMatrixDraft["topics"] = [];
    for (const topic of subject.topics) {
      if (
        typeof topic !== "object" ||
        topic === null ||
        !("name" in topic) ||
        typeof topic.name !== "string" ||
        topic.name.trim().length === 0 ||
        topic.name.length > 200 ||
        !("description" in topic) ||
        typeof topic.description !== "string" ||
        topic.description.length > 1200 ||
        !("estimatedMinutes" in topic) ||
        typeof topic.estimatedMinutes !== "number" ||
        !Number.isInteger(topic.estimatedMinutes) ||
        topic.estimatedMinutes < 1 ||
        topic.estimatedMinutes > 720
      ) {
        throw new LocalRagError("O worker retornou um tópico inválido.", 502);
      }
      topics.push({
        name: topic.name.trim(),
        description: topic.description.trim(),
        estimatedMinutes: topic.estimatedMinutes,
      });
      topicCount++;
    }
    subjects.push({
      name: subject.name.trim(),
      description: subject.description.trim(),
      topics,
    });
  }
  if (topicCount === 0 || topicCount > 500) {
    throw new LocalRagError(
      "O worker retornou uma quantidade inválida de tópicos.",
      502,
    );
  }
  return { subjects, model: value.model };
}

async function importMatrix(
  store: ContentStore,
  userId: string,
  contestId: string | undefined,
  matrix: MatrixSubject[],
) {
  const content = await store.listContent(userId, contestId);
  let subjectsCreated = 0;
  let topicsCreated = 0;
  let materialsCreated = 0;

  for (const seed of matrix) {
    let subject = content.subjects.find(
      (item) => normalizeText(item.name) === normalizeText(seed.name),
    );
    if (!subject) {
      subject = await store.createSubject(
        userId,
        { name: seed.name, description: seed.description },
        contestId,
      );
      content.subjects.push(subject);
      subjectsCreated++;
    }

    const existingTopics = content.topics.filter(
      (topic) => topic.subjectId === subject.id,
    );
    for (const seedTopic of seed.topics) {
      if (
        existingTopics.some(
          (topic) =>
            normalizeText(topic.name) === normalizeText(seedTopic.name),
        )
      ) {
        continue;
      }
      const topic = await store.createTopic(
        userId,
        subject.id,
        {
          name: seedTopic.name,
          description: seedTopic.description,
          status: "not_started",
          estimatedMinutes: seedTopic.estimatedMinutes,
        },
        contestId,
      );
      if (topic) {
        existingTopics.push(topic);
        content.topics.push(topic);
        topicsCreated++;
      }
    }

    const existingMaterials = content.materials.filter(
      (material) => material.subjectId === subject.id,
    );
    for (const source of seed.sources) {
      if (
        existingMaterials.some(
          (material) =>
            material.topicId === null &&
            normalizeText(material.title) === normalizeText(source.title),
        )
      ) {
        continue;
      }
      const material = await store.createMaterial(
        userId,
        subject.id,
        {
          topicId: null,
          title: source.title,
          type: source.type,
          url: source.url,
          text: source.text,
          professor: "",
          thumbnailUrl: "",
        },
        contestId,
      );
      if (material) {
        existingMaterials.push(material);
        content.materials.push(material);
        materialsCreated++;
      }
    }
  }

  return {
    subjectsCreated,
    topicsCreated,
    materialsCreated,
    subjectsInMatrix: matrix.length,
    topicsInMatrix: matrix.reduce(
      (total, subject) => total + subject.topics.length,
      0,
    ),
  };
}

async function importContestContent(
  store: ContentStore,
  userId: string,
  sourceContestId: string,
  targetContestId: string,
) {
  const [source, target] = await Promise.all([
    store.listContent(userId, sourceContestId),
    store.listContent(userId, targetContestId),
  ]);
  const topicIds = new Map<string, string>();
  let subjectsCreated = 0;
  let topicsCreated = 0;
  let materialsCreated = 0;

  for (const sourceSubject of source.subjects) {
    let targetSubject = target.subjects.find(
      (subject) =>
        normalizeText(subject.name) === normalizeText(sourceSubject.name),
    );
    if (!targetSubject) {
      targetSubject = await store.createSubject(
        userId,
        {
          name: sourceSubject.name,
          description: sourceSubject.description,
        },
        targetContestId,
      );
      target.subjects.push(targetSubject);
      subjectsCreated++;
    }

    const sourceTopics = source.topics.filter(
      (topic) => topic.subjectId === sourceSubject.id,
    );
    const targetTopics = target.topics.filter(
      (topic) => topic.subjectId === targetSubject.id,
    );
    for (const sourceTopic of sourceTopics) {
      let targetTopic = targetTopics.find(
        (topic) =>
          normalizeText(topic.name) === normalizeText(sourceTopic.name),
      );
      if (!targetTopic) {
        const createdTopic = await store.createTopic(
          userId,
          targetSubject.id,
          {
            name: sourceTopic.name,
            description: sourceTopic.description,
            status: "not_started",
            estimatedMinutes: sourceTopic.estimatedMinutes,
          },
          targetContestId,
        );
        if (!createdTopic) continue;
        targetTopic = createdTopic;
        targetTopics.push(targetTopic);
        target.topics.push(targetTopic);
        topicsCreated++;
      }
      topicIds.set(sourceTopic.id, targetTopic.id);
    }
  }

  for (const sourceMaterial of source.materials) {
    const targetSubject = target.subjects.find(
      (subject) =>
        normalizeText(subject.name) ===
        normalizeText(
          source.subjects.find((item) => item.id === sourceMaterial.subjectId)
            ?.name ?? "",
        ),
    );
    if (!targetSubject) continue;
    const targetTopicId =
      sourceMaterial.topicId === null
        ? null
        : (topicIds.get(sourceMaterial.topicId) ?? null);
    if (sourceMaterial.topicId !== null && targetTopicId === null) continue;
    const duplicate = target.materials.some(
      (material) =>
        material.subjectId === targetSubject.id &&
        material.topicId === targetTopicId &&
        material.type === sourceMaterial.type &&
        normalizeText(material.title) === normalizeText(sourceMaterial.title) &&
        material.url === sourceMaterial.url,
    );
    if (duplicate) continue;
    const material = await store.createMaterial(
      userId,
      targetSubject.id,
      {
        topicId: targetTopicId,
        title: sourceMaterial.title,
        type: sourceMaterial.type,
        url: sourceMaterial.url,
        text: sourceMaterial.text,
        professor: sourceMaterial.professor ?? "",
        thumbnailUrl: sourceMaterial.thumbnailUrl ?? "",
      },
      targetContestId,
    );
    if (material) {
      target.materials.push(material);
      materialsCreated++;
    }
  }

  return { subjectsCreated, topicsCreated, materialsCreated };
}

async function requireAuthentication(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  try {
    await request.jwtVerify();
  } catch {
    return reply.code(401).send({ error: "Autenticação necessária." });
  }
}

function requireLocalRag(client?: LocalRagClient): LocalRagClient {
  if (!client) {
    throw new LocalRagError("O serviço local de IA não está configurado.", 503);
  }
  return client;
}

async function getOwnedTopicContext(
  store: ContentStore,
  userId: string,
  topicId: string,
  contestId?: string,
) {
  const content = await store.listContent(userId, contestId);
  const topic = content.topics.find((item) => item.id === topicId);
  if (!topic) return null;
  const subject = content.subjects.find((item) => item.id === topic.subjectId);
  if (!subject) return null;
  return {
    topic,
    subject,
    materials: content.materials.filter(
      (material) => material.topicId === topicId,
    ),
  };
}

function parseLocalSources(
  value: unknown,
  options: { allowEmptyText?: boolean; allowEmptyUrl?: boolean } = {},
): { title: string; url: string; text: string }[] {
  if (!Array.isArray(value) || value.length > 20) {
    throw new LocalRagError(
      "O serviço local de IA retornou fontes inválidas.",
      502,
    );
  }
  return value.map((source: unknown) => {
    if (
      typeof source !== "object" ||
      source === null ||
      !("title" in source) ||
      !("url" in source) ||
      !("text" in source) ||
      typeof source.title !== "string" ||
      source.title.length === 0 ||
      source.title.length > 200 ||
      typeof source.url !== "string" ||
      source.url.length > 2048 ||
      (source.url.length === 0
        ? !options.allowEmptyUrl
        : !validHttpUrl(source.url)) ||
      typeof source.text !== "string" ||
      source.text.length > 20_000 ||
      (!options.allowEmptyText && source.text.trim().length === 0)
    ) {
      throw new LocalRagError(
        "O serviço local de IA retornou uma fonte inválida.",
        502,
      );
    }
    return {
      title: source.title.trim(),
      url: source.url,
      text: source.text.trim(),
    };
  });
}

function parseLocalTokenUsage(value: unknown): {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
} {
  if (
    typeof value !== "object" ||
    value === null ||
    !("promptTokens" in value) ||
    !("outputTokens" in value) ||
    !("totalTokens" in value) ||
    typeof value.promptTokens !== "number" ||
    typeof value.outputTokens !== "number" ||
    typeof value.totalTokens !== "number" ||
    !Number.isInteger(value.promptTokens) ||
    !Number.isInteger(value.outputTokens) ||
    !Number.isInteger(value.totalTokens) ||
    value.promptTokens < 0 ||
    value.outputTokens < 0 ||
    value.totalTokens !== value.promptTokens + value.outputTokens
  ) {
    throw new LocalRagError(
      "O serviço local de IA retornou uma contagem de tokens inválida.",
      502,
    );
  }
  return {
    promptTokens: value.promptTokens,
    outputTokens: value.outputTokens,
    totalTokens: value.totalTokens,
  };
}

function parseLocalModelName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > 100
  ) {
    throw new LocalRagError(
      "O serviço local de IA retornou um modelo inválido.",
      502,
    );
  }
  return value.trim();
}

function parseLocalCards(
  value: unknown,
): { question: string; answer: string }[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
    throw new LocalRagError(
      "O serviço local de IA retornou flashcards inválidos.",
      502,
    );
  }
  return value.map((card: unknown) => {
    if (
      typeof card !== "object" ||
      card === null ||
      !("question" in card) ||
      !("answer" in card) ||
      typeof card.question !== "string" ||
      typeof card.answer !== "string" ||
      card.question.trim().length === 0 ||
      card.question.trim().length > 800 ||
      card.answer.trim().length === 0 ||
      card.answer.trim().length > 1000
    ) {
      throw new LocalRagError(
        "O serviço local de IA retornou um flashcard inválido.",
        502,
      );
    }
    return { question: card.question.trim(), answer: card.answer.trim() };
  });
}

function isFlashcardArtifact(material: Material): boolean {
  return (
    material.type === "document" &&
    (material.text.startsWith(flashcardSessionPrefix) ||
      material.text.startsWith(reviewDeckPrefix))
  );
}

function getExistingFlashcardQuestions(materials: Material[]): string[] {
  const questions: string[] = [];
  for (const material of materials) {
    if (!isFlashcardArtifact(material)) continue;
    const prefix = material.text.startsWith(flashcardSessionPrefix)
      ? flashcardSessionPrefix
      : reviewDeckPrefix;
    try {
      const parsed: unknown = JSON.parse(material.text.slice(prefix.length));
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        !("cards" in parsed) ||
        !Array.isArray(parsed.cards)
      ) {
        continue;
      }
      for (const card of parsed.cards) {
        if (
          typeof card === "object" &&
          card !== null &&
          "question" in card &&
          typeof card.question === "string" &&
          card.question.trim()
        ) {
          questions.push(card.question.trim().slice(0, 500));
        }
      }
    } catch {
      continue;
    }
  }
  return questions.slice(0, 50);
}

function parseLocalQuestions(value: unknown): {
  statement: string;
  options: string[];
  correctOption: number;
  explanation: string;
}[] {
  if (!Array.isArray(value) || value.length < 3 || value.length > 8) {
    throw new LocalRagError(
      "O serviço local de IA retornou questões inválidas.",
      502,
    );
  }
  return value.map((question: unknown) => {
    if (
      typeof question !== "object" ||
      question === null ||
      !("statement" in question) ||
      typeof question.statement !== "string" ||
      question.statement.trim().length < 10 ||
      question.statement.trim().length > 20_000 ||
      !("options" in question) ||
      !Array.isArray(question.options) ||
      question.options.length !== 4 ||
      !question.options.every(
        (option: unknown) =>
          typeof option === "string" &&
          option.trim().length > 0 &&
          option.trim().length <= 2_000,
      ) ||
      new Set(
        question.options.map((option: string) => normalizeText(option.trim())),
      ).size !== question.options.length ||
      !("correctOption" in question) ||
      typeof question.correctOption !== "number" ||
      !Number.isInteger(question.correctOption) ||
      question.correctOption < 0 ||
      question.correctOption >= question.options.length ||
      !("explanation" in question) ||
      typeof question.explanation !== "string" ||
      question.explanation.trim().length === 0 ||
      question.explanation.trim().length > 10_000
    ) {
      throw new LocalRagError(
        "O serviço local de IA retornou uma questão inválida.",
        502,
      );
    }
    return {
      statement: question.statement.trim(),
      options: question.options.map((option: string) => option.trim()),
      correctOption: question.correctOption,
      explanation: question.explanation.trim(),
    };
  });
}

function generatedQuestionInputs(
  topicId: string,
  questions: ReturnType<typeof parseLocalQuestions>,
  sources: readonly { title: string; url: string }[],
): StudyQuestionInput[] {
  return questions.map((question) => {
    const citedSource = findGeneratedQuestionSource(
      question.explanation,
      sources,
    );
    return {
      topicId,
      ...question,
      explanation: linkGeneratedQuestionCitations(
        question.explanation,
        sources,
      ),
      source: {
        name: citedSource?.title ?? generatedQuestionSourceName,
        url: citedSource?.url ?? "",
        exam: "",
        board: "",
        role: "",
        year: null,
        number: "",
      },
      status: "active",
      statusNote: "",
    };
  });
}

async function getExistingTopicQuestions(
  questionStore: QuestionStore,
  userId: string,
  topicId: string,
  contestId?: string,
): Promise<StudyQuestion[]> {
  return (await questionStore.listQuestions(userId, contestId)).filter(
    (question) => question.topicId === topicId,
  );
}

async function createUniqueGeneratedQuestions(
  questionStore: QuestionStore,
  userId: string,
  subjectId: string,
  topicId: string,
  value: unknown,
  sources: readonly { title: string; url: string }[],
  contestId?: string,
): Promise<{ questions: StudyQuestion[]; duplicatesSkipped: number }> {
  const generated = generatedQuestionInputs(
    topicId,
    parseLocalQuestions(value),
    sources,
  );
  const existing = await getExistingTopicQuestions(
    questionStore,
    userId,
    topicId,
    contestId,
  );
  const unique = deduplicateGeneratedQuestions(generated, existing);
  return {
    questions: await questionStore.createQuestions(
      userId,
      subjectId,
      unique,
      contestId,
    ),
    duplicatesSkipped: generated.length - unique.length,
  };
}

async function getQuestionStatementsToAvoid(
  questionStore: QuestionStore,
  userId: string,
  topicId: string,
  contestId?: string,
): Promise<string[]> {
  const existing = await getExistingTopicQuestions(
    questionStore,
    userId,
    topicId,
    contestId,
  );
  return existing
    .slice(0, 50)
    .map((question) => question.statement.slice(0, 500));
}

function getTrustedProxy(value = process.env.TRUST_PROXY): boolean | string[] {
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;

  const proxies = value
    .split(",")
    .map((proxy) => proxy.trim())
    .filter((proxy) => proxy.length > 0);
  if (proxies.length === 0) {
    throw new Error(
      "TRUST_PROXY precisa ser false, true ou uma lista de proxies.",
    );
  }
  return proxies;
}

export async function buildApp(options: AppOptions) {
  const jwtSecret = options.jwtSecret ?? process.env.JWT_SECRET;
  const inviteCode = options.inviteCode ?? process.env.INVITE_CODE;

  if (jwtSecret === undefined || Buffer.byteLength(jwtSecret) < 32) {
    throw new Error("JWT_SECRET precisa ter pelo menos 32 bytes.");
  }
  if (inviteCode === undefined || inviteCode.length < 24) {
    throw new Error("INVITE_CODE precisa ter pelo menos 24 caracteres.");
  }

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: options.trustProxy ?? getTrustedProxy(),
  });
  const webOrigin =
    options.webOrigin ?? process.env.WEB_ORIGIN ?? "http://localhost:5173";
  const secureCookies = new URL(webOrigin).protocol === "https:";

  await app.register(cookie);
  await app.register(cors, {
    origin: (origin, callback) => callback(null, origin === webOrigin),
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"],
    credentials: true,
  });
  await app.register(jwt, {
    secret: jwtSecret,
    sign: { expiresIn: "1h" },
  });
  await app.register(rateLimit, {
    global: true,
    max: options.globalRateLimitMax ?? 100,
    timeWindow: "1 minute",
  });

  const dummyPasswordHash = await hashPassword(
    randomBytes(32).toString("base64url"),
  );
  const sessionCookieOptions = {
    httpOnly: true,
    secure: secureCookies,
    sameSite: secureCookies ? ("none" as const) : ("lax" as const),
    partitioned: secureCookies,
    path: "/",
  };

  function setSessionCookie(
    reply: FastifyReply,
    user: { id: string; email: string },
  ) {
    const token = app.jwt.sign(
      { email: user.email, tokenUse: "session" },
      { sub: user.id, expiresIn: "30d" },
    );
    reply.setCookie(sessionCookieName, token, {
      ...sessionCookieOptions,
      maxAge: sessionCookieMaxAgeSeconds,
    });
  }

  function clearSessionCookie(reply: FastifyReply) {
    reply.clearCookie(sessionCookieName, {
      ...sessionCookieOptions,
      maxAge: 0,
    });
  }

  function createAuthResponse(user: { id: string; email: string }) {
    const accessToken = app.jwt.sign({ email: user.email }, { sub: user.id });
    return { accessToken, user: { id: user.id, email: user.email } };
  }

  async function currentContestId(
    request: FastifyRequest,
  ): Promise<string | undefined> {
    if (!options.contestStore) return undefined;
    const header = request.headers["x-contest-id"];
    return options.contestStore.getContestId(
      request.user.sub,
      typeof header === "string" ? header : undefined,
    );
  }

  async function listContentForRequest(request: FastifyRequest) {
    return options.contentStore.listContent(
      request.user.sub,
      await currentContestId(request),
    );
  }

  async function listQuestionsForRequest(request: FastifyRequest) {
    return options.questionStore.listQuestions(
      request.user.sub,
      await currentContestId(request),
    );
  }

  async function requireTrustedOrigin(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const origin = request.headers.origin;
    if (origin && origin !== webOrigin) {
      return reply.code(403).send({ error: "Origem não autorizada." });
    }
  }

  app.get("/api/health", async () => ({ status: "ok" }));

  app.post<{ Body: RegisterBody }>(
    "/api/auth/register",
    {
      preHandler: requireTrustedOrigin,
      config: { rateLimit: { max: options.authRateLimitMax ?? 5 } },
      schema: {
        body: {
          ...credentialsSchema,
          required: ["email", "password", "inviteCode"],
          properties: {
            ...credentialsSchema.properties,
            inviteCode: { type: "string", minLength: 24, maxLength: 256 },
          },
        },
      },
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email)) {
        return reply.code(400).send({ error: "Informe um e-mail válido." });
      }

      if (!safeEqual(request.body.inviteCode, inviteCode)) {
        return reply.code(403).send({ error: "Convite inválido." });
      }

      if (await options.userStore.findByEmail(email)) {
        return reply
          .code(409)
          .send({ error: "Não foi possível criar essa conta." });
      }

      try {
        const passwordHash = await hashPassword(request.body.password);
        const user = await options.userStore.create(email, passwordHash);
        setSessionCookie(reply, user);
        return reply.code(201).send(createAuthResponse(user));
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === 11000
        ) {
          return reply
            .code(409)
            .send({ error: "Não foi possível criar essa conta." });
        }
        throw error;
      }
    },
  );

  app.post<{ Body: CredentialsBody }>(
    "/api/auth/login",
    {
      preHandler: requireTrustedOrigin,
      config: { rateLimit: { max: options.authRateLimitMax ?? 5 } },
      schema: { body: credentialsSchema },
    },
    async (request, reply) => {
      const email = normalizeEmail(request.body.email);
      if (!validEmail(email)) {
        return reply.code(401).send({ error: "E-mail ou senha incorretos." });
      }

      const user = await options.userStore.findByEmail(email);
      const passwordMatches = await verifyPassword(
        request.body.password,
        user?.passwordHash ?? dummyPasswordHash,
      );

      if (!user || !passwordMatches) {
        return reply.code(401).send({ error: "E-mail ou senha incorretos." });
      }

      setSessionCookie(reply, user);
      return createAuthResponse(user);
    },
  );

  app.post(
    "/api/auth/session",
    {
      preHandler: requireTrustedOrigin,
      config: { rateLimit: { max: options.authRateLimitMax ?? 30 } },
    },
    async (request, reply) => {
      const sessionToken = request.cookies[sessionCookieName];
      if (!sessionToken) {
        return reply.code(401).send({ error: "Sessão não encontrada." });
      }

      let payload: SessionTokenPayload;
      try {
        payload = app.jwt.verify<SessionTokenPayload>(sessionToken);
      } catch {
        clearSessionCookie(reply);
        return reply.code(401).send({ error: "Sessão expirada." });
      }

      if (payload.tokenUse !== "session" || !payload.sub || !payload.email) {
        clearSessionCookie(reply);
        return reply.code(401).send({ error: "Sessão inválida." });
      }
      const user = await options.userStore.findById(payload.sub);
      if (!user || user.email !== payload.email) {
        clearSessionCookie(reply);
        return reply.code(401).send({ error: "Sessão inválida." });
      }

      setSessionCookie(reply, user);
      return createAuthResponse(user);
    },
  );

  app.post(
    "/api/auth/logout",
    { preHandler: requireTrustedOrigin },
    async (_request, reply) => {
      clearSessionCookie(reply);
      return reply.code(204).send();
    },
  );

  app.get(
    "/api/auth/me",
    { preHandler: requireAuthentication },
    async (request, reply) => {
      const user = await options.userStore.findById(request.user.sub);
      if (!user || user.email !== request.user.email) {
        return reply.code(401).send({ error: "Sessão inválida." });
      }
      return { user: { id: user.id, email: user.email } };
    },
  );

  app.get(
    "/api/contests",
    { preHandler: requireAuthentication },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      return options.contestStore.listForUser(request.user.sub);
    },
  );

  app.post<{ Body: { name: string } }>(
    "/api/contests",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 120 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const name = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ error: "Informe o nome do concurso." });
      }
      const contest = await options.contestStore.createForUser(
        request.user.sub,
        name,
      );
      if (!contest) {
        return reply
          .code(409)
          .send({ error: "Já existe um concurso com esse nome." });
      }
      return reply.code(201).send(contest);
    },
  );

  app.patch<{ Body: { contestId: string } }>(
    "/api/contests/active",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const contest = await options.contestStore.activateForUser(
        request.user.sub,
        request.body.contestId,
      );
      if (!contest) {
        return reply.code(404).send({ error: "Concurso não encontrado." });
      }
      return { activeContestId: contest.id };
    },
  );

  app.patch<{
    Params: { contestId: string };
    Body: {
      name?: string;
      registrationDeadline?: string | null;
      examDate?: string | null;
    };
  }>(
    "/api/contests/:contestId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 120 },
            registrationDeadline: {
              anyOf: [
                { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                { type: "null" },
              ],
            },
            examDate: {
              anyOf: [
                { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
                { type: "null" },
              ],
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const { registrationDeadline, examDate } = request.body;
      if (
        (registrationDeadline !== undefined &&
          registrationDeadline !== null &&
          !validDateString(registrationDeadline)) ||
        (examDate !== undefined &&
          examDate !== null &&
          !validDateString(examDate))
      ) {
        return reply.code(400).send({ error: "Informe uma data válida." });
      }
      const contest = await options.contestStore.updateForUser(
        request.user.sub,
        request.params.contestId,
        request.body,
      );
      if (!contest) {
        return reply
          .code(409)
          .send({ error: "Concurso não encontrado ou nome já utilizado." });
      }
      return contest;
    },
  );

  app.delete<{ Params: { contestId: string } }>(
    "/api/contests/:contestId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const result = await options.contestStore.deleteForUser(
        request.user.sub,
        request.params.contestId,
      );
      if (result === "not-found") {
        return reply.code(404).send({ error: "Concurso não encontrado." });
      }
      if (result === "last-contest") {
        return reply
          .code(409)
          .send({ error: "A conta precisa manter pelo menos um concurso." });
      }
      return { deleted: true };
    },
  );

  app.post<{
    Params: { contestId: string };
    Body: { sourceContestId: string };
  }>(
    "/api/contests/:contestId/import-content",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["sourceContestId"],
          properties: {
            sourceContestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const targetContestId = await options.contestStore.getContestId(
        request.user.sub,
        request.params.contestId,
      );
      const sourceContestId = await options.contestStore.getContestId(
        request.user.sub,
        request.body.sourceContestId,
      );
      if (targetContestId === sourceContestId) {
        return reply.code(400).send({
          error: "Escolha outro concurso como origem do conteúdo.",
        });
      }
      return importContestContent(
        options.contentStore,
        request.user.sub,
        sourceContestId,
        targetContestId,
      );
    },
  );

  app.post<{
    Params: { contestId: string };
    Body: { syllabus: string };
  }>(
    "/api/contests/:contestId/generate-matrix",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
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
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      await options.contestStore.getContestId(
        request.user.sub,
        request.params.contestId,
      );
      const generated = await requireLocalRag(
        options.localRagClient,
      ).request<unknown>(
        "/matrix/generate",
        { syllabus: request.body.syllabus },
        240_000,
      );
      return validateGeneratedContestMatrix(generated);
    },
  );

  app.post<{
    Params: { contestId: string };
    Body: {
      subjects: {
        name: string;
        description?: string;
        topics: {
          name: string;
          description?: string;
          estimatedMinutes?: number;
        }[];
      }[];
    };
  }>(
    "/api/contests/:contestId/import-matrix",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
        body: {
          type: "object",
          additionalProperties: false,
          required: ["subjects"],
          properties: {
            subjects: {
              type: "array",
              minItems: 1,
              maxItems: 80,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["name", "topics"],
                properties: {
                  name: { type: "string", minLength: 1, maxLength: 200 },
                  description: { type: "string", maxLength: 1200 },
                  topics: {
                    type: "array",
                    maxItems: 100,
                    items: {
                      type: "object",
                      additionalProperties: false,
                      required: ["name"],
                      properties: {
                        name: { type: "string", minLength: 1, maxLength: 200 },
                        description: { type: "string", maxLength: 1200 },
                        estimatedMinutes: {
                          type: "integer",
                          minimum: 1,
                          maximum: 720,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const topicCount = request.body.subjects.reduce(
        (total, subject) => total + subject.topics.length,
        0,
      );
      if (topicCount > 500) {
        return reply.code(400).send({
          error: "A matriz pode conter no máximo 500 tópicos.",
        });
      }
      const contestId = await options.contestStore.getContestId(
        request.user.sub,
        request.params.contestId,
      );
      return importMatrix(
        options.contentStore,
        request.user.sub,
        contestId,
        request.body.subjects.map((subject) => ({
          name: subject.name,
          description: subject.description ?? "",
          topics: subject.topics.map((topic) => ({
            name: topic.name,
            description: topic.description ?? "",
            estimatedMinutes: topic.estimatedMinutes ?? 30,
          })),
          sources: [],
        })),
      );
    },
  );

  app.post<{ Params: { contestId: string } }>(
    "/api/contests/:contestId/import-ufc-matrix",
    {
      preHandler: requireAuthentication,
      schema: {
        params: {
          type: "object",
          additionalProperties: false,
          required: ["contestId"],
          properties: {
            contestId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!options.contestStore) {
        return reply
          .code(503)
          .send({ error: "O gerenciamento de concursos não está disponível." });
      }
      const contestId = await options.contestStore.getContestId(
        request.user.sub,
        request.params.contestId,
      );
      return importMatrix(
        options.contentStore,
        request.user.sub,
        contestId,
        STUDY_MATRIX,
      );
    },
  );

  app.get(
    "/api/content",
    { preHandler: requireAuthentication },
    listContentForRequest,
  );

  app.post<{ Params: { topicId: string }; Body: AiSearchBody }>(
    "/api/topics/:topicId/ai/search",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["query"],
          properties: {
            query: { type: "string", minLength: 2, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const topicContext = await getOwnedTopicContext(
        options.contentStore,
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!topicContext) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }

      const query = request.body.query.trim();
      if (!query) {
        return reply.code(400).send({ error: "Informe o assunto da busca." });
      }

      try {
        const result = await requireLocalRag(options.localRagClient).request<{
          sources: unknown;
        }>("/search", {
          query: `${topicContext.subject.name} ${topicContext.topic.name} ${query}`,
        });
        const sources = parseLocalSources(result.sources);
        const contestId = await currentContestId(request);
        const materials = await Promise.all(
          sources.map((source) =>
            options.contentStore.upsertWebMaterial(
              request.user.sub,
              topicContext.subject.id,
              topicContext.topic.id,
              {
                title: source.title,
                type: "article",
                url: source.url,
                text: source.text,
                professor: "",
                thumbnailUrl: "",
              },
              contestId,
            ),
          ),
        );
        const savedMaterials = materials.filter(
          (material): material is Material => material !== null,
        );
        if (savedMaterials.length !== sources.length) {
          return reply.code(409).send({
            error:
              "O tópico mudou durante a busca. Atualize o conteúdo e tente novamente.",
          });
        }
        return {
          sources: savedMaterials.map((material) => ({
            id: material.id,
            title: material.title,
            url: material.url,
          })),
        };
      } catch (error) {
        if (error instanceof LocalRagError) {
          request.log.warn(
            { err: error },
            "Falha na busca local de materiais.",
          );
          return reply.code(error.statusCode).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { topicId: string } }>(
    "/api/topics/:topicId/ai/index",
    {
      preHandler: requireAuthentication,
      schema: { params: topicParamsSchema },
    },
    async (request, reply) => {
      const topicContext = await getOwnedTopicContext(
        options.contentStore,
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!topicContext) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }
      const documents = topicContext.materials
        .filter(
          (material) =>
            !isFlashcardArtifact(material) && (material.url || material.text),
        )
        .map((material) => ({
          materialId: material.id,
          title: material.title,
          url: material.url,
          text: material.text,
        }));

      try {
        const result = await requireLocalRag(options.localRagClient).request<{
          indexedChunks: number;
          skippedMaterials: number;
          failedMaterials: { title: string; source: string; reason: string }[];
        }>("/index", {
          userId: request.user.sub,
          topicId: topicContext.topic.id,
          documents,
        });
        if (
          !Number.isInteger(result.indexedChunks) ||
          result.indexedChunks < 0 ||
          !Number.isInteger(result.skippedMaterials) ||
          result.skippedMaterials < 0 ||
          !Array.isArray(result.failedMaterials) ||
          result.failedMaterials.length > 100 ||
          result.failedMaterials.some(
            (failure) =>
              typeof failure !== "object" ||
              failure === null ||
              typeof failure.title !== "string" ||
              failure.title.length > 200 ||
              typeof failure.source !== "string" ||
              failure.source.length > 200 ||
              typeof failure.reason !== "string" ||
              failure.reason.length > 300,
          )
        ) {
          throw new LocalRagError(
            "O serviço local de IA retornou um resultado de indexação inválido.",
            502,
          );
        }
        return result;
      } catch (error) {
        if (error instanceof LocalRagError) {
          request.log.warn(
            { err: error },
            "Falha ao indexar materiais locais.",
          );
          return reply.code(error.statusCode).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { topicId: string };
    Body: AiQuestionBody;
  }>(
    "/api/topics/:topicId/ai/chat",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["question"],
          properties: {
            question: { type: "string", minLength: 2, maxLength: 4000 },
          },
        },
      },
    },
    async (request, reply) => {
      const topicContext = await getOwnedTopicContext(
        options.contentStore,
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!topicContext) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }

      try {
        const result = await requireLocalRag(options.localRagClient).request<{
          answer: unknown;
          model?: unknown;
          sources: unknown;
        }>(
          "/chat",
          {
            userId: request.user.sub,
            topicId: topicContext.topic.id,
            materialIds: topicContext.materials.map((material) => material.id),
            question: request.body.question.trim(),
          },
          localRagChatTimeoutMs,
        );
        if (typeof result.answer !== "string" || !result.answer.trim()) {
          throw new LocalRagError(
            "O serviço local de IA retornou uma resposta inválida.",
            502,
          );
        }
        const model = parseLocalModelName(result.model);
        return {
          answer: result.answer,
          sources: parseLocalSources(result.sources, {
            allowEmptyText: true,
            allowEmptyUrl: true,
          }),
          ...(model ? { model } : {}),
        };
      } catch (error) {
        if (error instanceof LocalRagError) {
          request.log.warn({ err: error }, "Falha no chat local.");
          return reply.code(error.statusCode).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { topicId: string };
    Body: AiGenerationBody;
  }>(
    "/api/topics/:topicId/ai/study-material",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["prompt", "mode"],
          properties: {
            prompt: { type: "string", minLength: 1, maxLength: 1000 },
            mode: {
              type: "string",
              enum: ["flashcards", "mindmap", "questions"],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const topicContext = await getOwnedTopicContext(
        options.contentStore,
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!topicContext) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }

      try {
        const existingQuestionStatements =
          request.body.mode === "questions"
            ? await getQuestionStatementsToAvoid(
                options.questionStore,
                request.user.sub,
                topicContext.topic.id,
                await currentContestId(request),
              )
            : undefined;
        const existingFlashcards =
          request.body.mode === "flashcards"
            ? getExistingFlashcardQuestions(topicContext.materials)
            : undefined;
        const sourceMaterials = topicContext.materials.filter(
          (material) => !isFlashcardArtifact(material),
        );
        const result = await requireLocalRag(options.localRagClient).request<{
          cards?: unknown;
          model?: unknown;
          mermaidCode?: unknown;
          questions?: unknown;
          sources: unknown;
          usage?: unknown;
        }>("/generate", {
          userId: request.user.sub,
          topicId: topicContext.topic.id,
          materialIds: sourceMaterials.map((material) => material.id),
          prompt: request.body.prompt.trim(),
          mode: request.body.mode,
          ...(existingQuestionStatements
            ? { existingQuestions: existingQuestionStatements }
            : {}),
          ...(existingFlashcards ? { existingFlashcards } : {}),
        });
        const sources = parseLocalSources(result.sources, {
          allowEmptyText: true,
          allowEmptyUrl: true,
        });
        const model = parseLocalModelName(result.model);
        if (request.body.mode === "mindmap") {
          if (
            typeof result.mermaidCode !== "string" ||
            !/^mindmap(?:\s|$)/i.test(result.mermaidCode.trim())
          ) {
            throw new LocalRagError(
              "O serviço local de IA retornou um mapa mental inválido.",
              502,
            );
          }
          return {
            mermaidCode: result.mermaidCode,
            sources,
            ...(model ? { model } : {}),
          };
        }
        if (request.body.mode === "questions") {
          if (!("questions" in result)) {
            throw new LocalRagError(
              "O serviço local de IA retornou questões inválidas.",
              502,
            );
          }
          const generated = await createUniqueGeneratedQuestions(
            options.questionStore,
            request.user.sub,
            topicContext.topic.subjectId,
            topicContext.topic.id,
            result.questions,
            sources,
            await currentContestId(request),
          );
          return {
            ...generated,
            sources,
            ...(model ? { model } : {}),
          };
        }
        if (request.body.mode === "flashcards") {
          const generatedCards = parseLocalCards(result.cards);
          const cards = deduplicateGeneratedFlashcards(
            generatedCards,
            existingFlashcards ?? [],
          );
          return {
            cards,
            duplicatesSkipped: generatedCards.length - cards.length,
            sources,
            usage: parseLocalTokenUsage(result.usage),
            ...(model ? { model } : {}),
          };
        }
        return {
          cards: parseLocalCards(result.cards),
          sources,
          usage: parseLocalTokenUsage(result.usage),
          ...(model ? { model } : {}),
        };
      } catch (error) {
        if (error instanceof LocalRagError) {
          request.log.warn(
            { err: error },
            "Falha ao gerar material de estudo.",
          );
          return reply.code(error.statusCode).send({ error: error.message });
        }
        throw error;
      }
    },
  );

  app.post<{
    Params: { topicId: string };
    Body: AiGenerationBody;
  }>(
    "/api/topics/:topicId/ai/study-material/stream",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["prompt", "mode"],
          properties: {
            prompt: { type: "string", minLength: 1, maxLength: 1000 },
            mode: {
              type: "string",
              enum: ["flashcards", "mindmap", "questions"],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const topicContext = await getOwnedTopicContext(
        options.contentStore,
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!topicContext) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }

      let streamStarted = false;
      const send = (event: unknown): void => {
        if (streamStarted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(`${JSON.stringify(event)}\n`);
        }
      };

      try {
        const existingQuestionStatements =
          request.body.mode === "questions"
            ? await getQuestionStatementsToAvoid(
                options.questionStore,
                request.user.sub,
                topicContext.topic.id,
                await currentContestId(request),
              )
            : undefined;
        const existingFlashcards =
          request.body.mode === "flashcards"
            ? getExistingFlashcardQuestions(topicContext.materials)
            : undefined;
        const sourceMaterials = topicContext.materials.filter(
          (material) => !isFlashcardArtifact(material),
        );
        await requireLocalRag(options.localRagClient).stream(
          "/generate/stream",
          {
            userId: request.user.sub,
            topicId: topicContext.topic.id,
            materialIds: sourceMaterials.map((material) => material.id),
            prompt: request.body.prompt.trim(),
            mode: request.body.mode,
            ...(existingQuestionStatements
              ? { existingQuestions: existingQuestionStatements }
              : {}),
            ...(existingFlashcards ? { existingFlashcards } : {}),
          },
          () => {
            const responseHeaders: Record<string, string | number | string[]> =
              {};
            for (const [name, value] of Object.entries(reply.getHeaders())) {
              if (value !== undefined) responseHeaders[name] = value;
            }
            reply.hijack();
            reply.raw.writeHead(200, {
              ...responseHeaders,
              "content-type": "application/x-ndjson; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              "x-accel-buffering": "no",
            });
            streamStarted = true;
          },
          async (event) => {
            if (
              typeof event !== "object" ||
              event === null ||
              !("type" in event)
            ) {
              throw new LocalRagError(
                "O serviço local de IA transmitiu um evento inválido.",
                502,
              );
            }
            if (event.type === "progress") {
              if (
                !("estimatedPromptTokens" in event) ||
                !("estimatedOutputTokens" in event) ||
                !("estimatedTotalTokens" in event) ||
                typeof event.estimatedPromptTokens !== "number" ||
                typeof event.estimatedOutputTokens !== "number" ||
                typeof event.estimatedTotalTokens !== "number" ||
                !Number.isInteger(event.estimatedPromptTokens) ||
                !Number.isInteger(event.estimatedOutputTokens) ||
                !Number.isInteger(event.estimatedTotalTokens) ||
                event.estimatedPromptTokens < 0 ||
                event.estimatedOutputTokens < 0 ||
                event.estimatedTotalTokens !==
                  event.estimatedPromptTokens + event.estimatedOutputTokens ||
                event.estimatedTotalTokens > 1_000_000 ||
                event.estimatedOutputTokens > 1_000_000
              ) {
                throw new LocalRagError(
                  "O serviço local de IA transmitiu um progresso inválido.",
                  502,
                );
              }
              send({
                type: "progress",
                estimatedPromptTokens: event.estimatedPromptTokens,
                estimatedOutputTokens: event.estimatedOutputTokens,
                estimatedTotalTokens: event.estimatedTotalTokens,
              });
              return;
            }
            if (event.type === "error") {
              if (
                !("error" in event) ||
                typeof event.error !== "string" ||
                event.error.length > 1000
              ) {
                throw new LocalRagError(
                  "O serviço local de IA transmitiu um erro inválido.",
                  502,
                );
              }
              send({ type: "error", error: event.error });
              return;
            }
            if (
              event.type !== "result" ||
              !("result" in event) ||
              typeof event.result !== "object" ||
              event.result === null ||
              !("sources" in event.result) ||
              !("usage" in event.result)
            ) {
              throw new LocalRagError(
                "O serviço local de IA retornou um resultado inválido.",
                502,
              );
            }

            const result = event.result;
            const sources = parseLocalSources(result.sources, {
              allowEmptyText: true,
              allowEmptyUrl: true,
            });
            const usage = parseLocalTokenUsage(result.usage);
            const model =
              "model" in result ? parseLocalModelName(result.model) : undefined;
            if (request.body.mode === "mindmap") {
              if (
                !("mermaidCode" in result) ||
                typeof result.mermaidCode !== "string" ||
                !/^mindmap(?:\s|$)/i.test(result.mermaidCode.trim())
              ) {
                throw new LocalRagError(
                  "O serviço local de IA retornou um mapa mental inválido.",
                  502,
                );
              }
              send({
                type: "result",
                result: {
                  mermaidCode: result.mermaidCode,
                  sources,
                  usage,
                  ...(model ? { model } : {}),
                },
              });
              return;
            }

            if (request.body.mode === "questions") {
              if (!("questions" in result)) {
                throw new LocalRagError(
                  "O serviço local de IA retornou questões inválidas.",
                  502,
                );
              }
              const generated = await createUniqueGeneratedQuestions(
                options.questionStore,
                request.user.sub,
                topicContext.topic.subjectId,
                topicContext.topic.id,
                result.questions,
                sources,
                await currentContestId(request),
              );
              send({
                type: "result",
                result: {
                  ...generated,
                  sources,
                  usage,
                  ...(model ? { model } : {}),
                },
              });
              return;
            }

            if (!("cards" in result)) {
              throw new LocalRagError(
                "O serviço local de IA retornou flashcards inválidos.",
                502,
              );
            }
            const generatedCards = parseLocalCards(result.cards);
            const cards =
              request.body.mode === "flashcards"
                ? deduplicateGeneratedFlashcards(
                    generatedCards,
                    existingFlashcards ?? [],
                  )
                : generatedCards;
            send({
              type: "result",
              result: {
                cards,
                ...(request.body.mode === "flashcards"
                  ? {
                      duplicatesSkipped: generatedCards.length - cards.length,
                    }
                  : {}),
                sources,
                usage,
                ...(model ? { model } : {}),
              },
            });
          },
        );
      } catch (error) {
        const streamError =
          error instanceof LocalRagError
            ? error
            : new LocalRagError(
                "O serviço local de IA está indisponível.",
                503,
              );
        request.log.warn({ err: streamError }, "Falha na geração em fluxo.");
        if (streamStarted) {
          send({ type: "error", error: streamError.message });
        } else {
          return reply
            .code(streamError.statusCode)
            .send({ error: streamError.message });
        }
      } finally {
        if (streamStarted && !reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      }
    },
  );

  app.get(
    "/api/questions",
    { preHandler: requireAuthentication },
    listQuestionsForRequest,
  );

  app.post<{ Params: { questionId: string }; Body: QuestionAttemptBody }>(
    "/api/questions/:questionId/attempts",
    {
      preHandler: requireAuthentication,
      schema: {
        params: questionParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["selectedOption"],
          properties: {
            selectedOption: { type: "integer", minimum: 0, maximum: 5 },
          },
        },
      },
    },
    async (request, reply) => {
      const attempt = await options.questionStore.recordAttempt(
        request.user.sub,
        request.params.questionId,
        request.body.selectedOption,
        await currentContestId(request),
      );
      if (!attempt) {
        return reply
          .code(404)
          .send({ error: "Questão não encontrada ou alternativa inválida." });
      }
      return attempt;
    },
  );

  app.post(
    "/api/questions/import-ufc-governance",
    { preHandler: requireAuthentication },
    async (request, reply) => {
      const userId = request.user.sub;
      const contestId = await currentContestId(request);
      const [content, existingQuestions] = await Promise.all([
        options.contentStore.listContent(userId, contestId),
        options.questionStore.listQuestions(userId, contestId),
      ]);
      const activeSubjectIds = new Set(
        content.subjects
          .filter((subject) => !subject.archived)
          .map((subject) => subject.id),
      );
      const activeTopics = content.topics.filter((topic) =>
        activeSubjectIds.has(topic.subjectId),
      );
      const topicByName = new Map(
        activeTopics.map((topic) => [normalizeText(topic.name), topic]),
      );
      const missingTopics = [
        ...new Set(
          UFC_GOVERNANCE_QUESTIONS.filter(
            (question) => !topicByName.has(normalizeText(question.topicName)),
          ).map((question) => question.topicName),
        ),
      ];
      if (missingTopics.length > 0) {
        return reply.code(409).send({
          error:
            "Importe a matriz de estudos antes de adicionar este conjunto de questões.",
          missingTopics,
        });
      }

      const existingKeys = new Set(
        existingQuestions
          .filter(
            (question) =>
              question.source.name === UFC_GOVERNANCE_QUESTION_SOURCE,
          )
          .map((question) => question.source.number),
      );
      let createdCount = 0;
      let existingCount = 0;
      for (const seed of UFC_GOVERNANCE_QUESTIONS) {
        if (existingKeys.has(seed.source.number)) {
          existingCount++;
          continue;
        }
        const topic = topicByName.get(normalizeText(seed.topicName));
        if (!topic) {
          throw new Error(
            `O tópico "${seed.topicName}" desapareceu durante a importação.`,
          );
        }
        await options.questionStore.createQuestion(
          userId,
          topic.subjectId,
          {
            topicId: topic.id,
            statement: seed.statement,
            options: seed.options,
            correctOption: seed.correctOption,
            explanation: seed.explanation,
            source: seed.source,
            status: seed.status,
            statusNote: seed.statusNote,
          },
          contestId,
        );
        createdCount++;
      }
      return {
        createdCount,
        existingCount,
        totalCount: UFC_GOVERNANCE_QUESTIONS.length,
      };
    },
  );

  app.post<{ Body: QuestionBody }>(
    "/api/questions",
    {
      preHandler: requireAuthentication,
      schema: { body: questionBodySchema() },
    },
    async (request, reply) => {
      const input = questionInput(request.body);
      const validationError = validateQuestion(input);
      if (validationError) {
        return reply.code(400).send({ error: validationError });
      }

      const contestId = await currentContestId(request);
      const content = await options.contentStore.listContent(
        request.user.sub,
        contestId,
      );
      const topic = content.topics.find((item) => item.id === input.topicId);
      if (!topic) {
        return reply.code(404).send({
          error: "O tópico informado não pertence à sua conta.",
        });
      }

      const question = await options.questionStore.createQuestion(
        request.user.sub,
        topic.subjectId,
        input,
        contestId,
      );
      return reply.code(201).send(question);
    },
  );

  app.patch<{ Params: { questionId: string }; Body: QuestionBody }>(
    "/api/questions/:questionId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: questionParamsSchema,
        body: questionBodySchema(),
      },
    },
    async (request, reply) => {
      const input = questionInput(request.body);
      const validationError = validateQuestion(input);
      if (validationError) {
        return reply.code(400).send({ error: validationError });
      }

      const contestId = await currentContestId(request);
      const content = await options.contentStore.listContent(
        request.user.sub,
        contestId,
      );
      const topic = content.topics.find((item) => item.id === input.topicId);
      if (!topic) {
        return reply.code(404).send({
          error: "O tópico informado não pertence à sua conta.",
        });
      }

      const question = await options.questionStore.updateQuestion(
        request.user.sub,
        request.params.questionId,
        topic.subjectId,
        input,
        contestId,
      );
      if (!question) {
        return reply.code(404).send({ error: "Questão não encontrada." });
      }
      return question;
    },
  );

  app.delete<{ Params: { questionId: string } }>(
    "/api/questions/:questionId",
    {
      preHandler: requireAuthentication,
      schema: { params: questionParamsSchema },
    },
    async (request, reply) => {
      const deleted = await options.questionStore.deleteQuestion(
        request.user.sub,
        request.params.questionId,
        await currentContestId(request),
      );
      if (!deleted) {
        return reply.code(404).send({ error: "Questão não encontrada." });
      }
      return { deleted: true };
    },
  );

  app.post(
    "/api/content/import-matrix",
    { preHandler: requireAuthentication },
    async (request, reply) => {
      const contestId = await currentContestId(request);
      return reply
        .code(200)
        .send(
          await importMatrix(
            options.contentStore,
            request.user.sub,
            contestId,
            STUDY_MATRIX,
          ),
        );
    },
  );

  app.get(
    "/api/planning/plans",
    { preHandler: requireAuthentication },
    async (request) => {
      const plans = await options.planningStore.listPlans(
        request.user.sub,
        await currentContestId(request),
      );
      return {
        plans,
        activePlanId:
          plans.find((plan) => plan.active)?.id ?? plans[0]?.id ?? null,
      };
    },
  );

  app.post<{ Body: StudyPlanBody }>(
    "/api/planning/plans",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 80 },
            topicIds: {
              type: "array",
              uniqueItems: true,
              maxItems: 1000,
              items: { type: "string", minLength: 1, maxLength: 64 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ error: "Informe um nome para o plano." });
      }
      if (name.length > 80) {
        return reply.code(400).send({
          error: "O nome do planejamento deve ter até 80 caracteres.",
        });
      }
      const topicIds = request.body.topicIds ?? [];
      const contestId = await currentContestId(request);
      if (topicIds.length > 0) {
        const content = await options.contentStore.listContent(
          request.user.sub,
          contestId,
        );
        const activeSubjectIds = new Set(
          content.subjects
            .filter((subject) => !subject.archived)
            .map((subject) => subject.id),
        );
        const availableTopicIds = new Set(
          content.topics
            .filter((topic) => activeSubjectIds.has(topic.subjectId))
            .map((topic) => topic.id),
        );
        if (topicIds.some((id) => !availableTopicIds.has(id))) {
          return reply.code(400).send({
            error: "Um ou mais tópicos selecionados não estão disponíveis.",
          });
        }
      }
      const plan = await options.planningStore.createPlan(
        request.user.sub,
        name,
        topicIds,
        contestId,
      );
      return reply.code(201).send(plan);
    },
  );

  app.patch<{ Params: { planId: string } }>(
    "/api/planning/plans/:planId/activate",
    {
      preHandler: requireAuthentication,
      schema: { params: studyPlanParamsSchema },
    },
    async (request, reply) => {
      const plan = await options.planningStore.activatePlan(
        request.user.sub,
        request.params.planId,
        await currentContestId(request),
      );
      if (!plan) {
        return reply.code(404).send({ error: "Planejamento não encontrado." });
      }
      return plan;
    },
  );

  app.delete<{ Params: { planId: string } }>(
    "/api/planning/plans/:planId",
    {
      preHandler: requireAuthentication,
      schema: { params: studyPlanParamsSchema },
    },
    async (request, reply) => {
      const result = await options.planningStore.deletePlan(
        request.user.sub,
        request.params.planId,
        await currentContestId(request),
      );
      if (result === "not_found") {
        return reply.code(404).send({ error: "Planejamento não encontrado." });
      }
      if (result === "default_plan") {
        return reply.code(409).send({
          error: "O planejamento padrão não pode ser removido.",
        });
      }
      if (result === "last_plan") {
        return reply.code(409).send({
          error: "Não é possível remover o único planejamento da conta.",
        });
      }
      return { deleted: true };
    },
  );

  app.get(
    "/api/planning/preferences",
    { preHandler: requireAuthentication },
    async (request) => {
      const activePlan = await options.planningStore.getActivePlan(
        request.user.sub,
        await currentContestId(request),
      );
      return activePlan.preferences;
    },
  );

  app.patch<{ Body: PreferencesBody }>(
    "/api/planning/preferences",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["studyDays", "minutesPerDay", "targetDate"],
          properties: {
            studyDays: {
              type: "array",
              uniqueItems: true,
              items: { type: "integer", enum: weekdays },
            },
            minutesPerDay: { type: "integer", minimum: 15, maximum: 480 },
            targetDate: {
              anyOf: [{ type: "null" }, { type: "string", format: "date" }],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const preferences: StudyPreferences = {
        studyDays: [...request.body.studyDays].sort((a, b) => a - b),
        minutesPerDay: request.body.minutesPerDay,
        targetDate: request.body.targetDate,
      };
      if (
        preferences.targetDate !== null &&
        !validDateString(preferences.targetDate)
      ) {
        return reply.code(400).send({
          error: "Informe uma data-alvo válida no formato AAAA-MM-DD.",
        });
      }
      const activePlan = await options.planningStore.getActivePlan(
        request.user.sub,
        await currentContestId(request),
      );
      return options.planningStore.savePreferences(
        request.user.sub,
        activePlan.id,
        preferences,
        await currentContestId(request),
      );
    },
  );

  app.patch<{ Body: TopicSelectionBody }>(
    "/api/planning/topics",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["topicIds"],
          properties: {
            topicIds: {
              type: "array",
              uniqueItems: true,
              maxItems: 1000,
              items: { type: "string", minLength: 1, maxLength: 64 },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user.sub;
      const contestId = await currentContestId(request);
      const [activePlan, content] = await Promise.all([
        options.planningStore.getActivePlan(userId, contestId),
        options.contentStore.listContent(userId, contestId),
      ]);
      const activeSubjectIds = new Set(
        content.subjects
          .filter((subject) => !subject.archived)
          .map((subject) => subject.id),
      );
      const availableTopicIds = new Set(
        content.topics
          .filter((topic) => activeSubjectIds.has(topic.subjectId))
          .map((topic) => topic.id),
      );
      if (request.body.topicIds.some((id) => !availableTopicIds.has(id))) {
        return reply.code(400).send({
          error: "Um ou mais tópicos selecionados não estão disponíveis.",
        });
      }
      const topicIds = [...request.body.topicIds].sort();
      const selectedTopicIds = await options.planningStore.saveSelectedTopics(
        userId,
        activePlan.id,
        topicIds,
        contestId,
      );
      return { selectedTopicIds };
    },
  );

  app.get(
    "/api/planning",
    { preHandler: requireAuthentication },
    async (request) => {
      const userId = request.user.sub;
      const contestId = await currentContestId(request);
      const [content, plans] = await Promise.all([
        options.contentStore.listContent(userId, contestId),
        options.planningStore.listPlans(userId, contestId),
      ]);
      const activePlan = plans.find((plan) => plan.active) ?? plans[0];
      if (!activePlan) {
        throw new Error("Não foi possível carregar o planejamento ativo.");
      }
      const now = new Date();
      for (const topic of content.topics) {
        if (
          topic.status === "studied" &&
          topic.reviewDueAt !== null &&
          topic.reviewDueAt <= now
        ) {
          const updated = await options.contentStore.updateTopic(
            userId,
            topic.id,
            { status: "review_pending" },
            contestId,
          );
          if (updated) Object.assign(topic, updated);
        }
      }
      const weekStart = startOfWeek(now);
      const weekEnd = new Date(
        Date.parse(`${weekStart}T00:00:00.000Z`) + 6 * 24 * 60 * 60 * 1000,
      )
        .toISOString()
        .slice(0, 10);
      const [sessions, overrides] = await Promise.all([
        options.planningStore.listSessions(
          userId,
          activePlan.id,
          weekStart,
          weekEnd,
        ),
        options.planningStore.listPlanOverrides(
          userId,
          activePlan.id,
          weekStart,
          contestId,
        ),
      ]);
      const selectedTopicIds =
        activePlan.selectedTopicIds === null
          ? null
          : new Set(activePlan.selectedTopicIds);
      const planContent =
        selectedTopicIds === null
          ? content
          : {
              ...content,
              topics: content.topics.filter((topic) =>
                selectedTopicIds.has(topic.id),
              ),
            };
      const plan = generateWeeklyPlan(
        planContent,
        activePlan.preferences,
        sessions,
        overrides,
        now,
      );
      return {
        plans: plans.map(({ id, name, active, createdAt }) => ({
          id,
          name,
          active,
          createdAt,
        })),
        activePlan: {
          id: activePlan.id,
          name: activePlan.name,
          selectedTopicIds: activePlan.selectedTopicIds,
        },
        preferences: activePlan.preferences,
        plan,
        sessions,
      };
    },
  );

  app.patch<{ Params: { topicId: string }; Body: PlanItemBody }>(
    "/api/planning/items/:topicId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["plannedDate"],
          properties: { plannedDate: { type: "string", format: "date" } },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user.sub;
      const contestId = await currentContestId(request);
      const topic = await options.contentStore.updateTopic(
        userId,
        request.params.topicId,
        {},
        contestId,
      );
      if (!topic || topic.status === "studied") {
        return reply.code(404).send({
          error: "Tópico ativo não encontrado para ajustar o plano.",
        });
      }
      const activePlan = await options.planningStore.getActivePlan(
        userId,
        contestId,
      );
      const preferences = activePlan.preferences;
      const weekStart = startOfWeek(new Date());
      const weekEnd = new Date(
        Date.parse(`${weekStart}T00:00:00.000Z`) + 6 * 24 * 60 * 60 * 1000,
      )
        .toISOString()
        .slice(0, 10);
      const weekday =
        (new Date(`${request.body.plannedDate}T00:00:00.000Z`).getUTCDay() +
          6) %
        7;
      if (
        !validDateString(request.body.plannedDate) ||
        request.body.plannedDate < weekStart ||
        request.body.plannedDate > weekEnd ||
        !preferences.studyDays.includes(weekday) ||
        request.body.plannedDate < new Date().toISOString().slice(0, 10)
      ) {
        return reply.code(400).send({
          error:
            "Escolha um dia disponível, de hoje até o fim da semana atual.",
        });
      }
      return options.planningStore.savePlanOverride(
        userId,
        activePlan.id,
        topic.id,
        weekStart,
        request.body.plannedDate,
        contestId,
      );
    },
  );

  app.delete<{ Params: { topicId: string } }>(
    "/api/planning/items/:topicId",
    {
      preHandler: requireAuthentication,
      schema: { params: topicParamsSchema },
    },
    async (request, reply) => {
      const weekStart = startOfWeek(new Date());
      const contestId = await currentContestId(request);
      const activePlan = await options.planningStore.getActivePlan(
        request.user.sub,
        contestId,
      );
      const deleted = await options.planningStore.deletePlanOverride(
        request.user.sub,
        activePlan.id,
        request.params.topicId,
        weekStart,
        contestId,
      );
      if (!deleted) {
        return reply.code(404).send({ error: "Ajuste manual não encontrado." });
      }
      return { deleted: true };
    },
  );

  app.post<{ Params: { topicId: string }; Body: SessionBody }>(
    "/api/topics/:topicId/sessions",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          oneOf: [
            {
              required: ["durationMinutes"],
              not: { required: ["durationSeconds"] },
            },
            {
              required: ["durationSeconds"],
              not: { required: ["durationMinutes"] },
            },
          ],
          properties: {
            kind: { type: "string", enum: ["study", "review"] },
            date: { type: "string", format: "date" },
            durationMinutes: { type: "integer", minimum: 1, maximum: 720 },
            durationSeconds: { type: "integer", minimum: 1, maximum: 43_200 },
            notes: { type: "string", maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const userId = request.user.sub;
      const contestId = await currentContestId(request);
      const topic = await options.contentStore.updateTopic(
        userId,
        request.params.topicId,
        {},
        contestId,
      );
      if (!topic) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }
      const sessionDate =
        request.body.date ?? new Date().toISOString().slice(0, 10);
      if (
        !validDateString(sessionDate) ||
        sessionDate > new Date().toISOString().slice(0, 10)
      ) {
        return reply.code(400).send({
          error:
            "A data da sessão precisa ser válida e não pode estar no futuro.",
        });
      }
      const activePlan = await options.planningStore.getActivePlan(
        userId,
        contestId,
      );
      const session = await options.planningStore.createSession(userId, {
        planId: activePlan.id,
        topicId: topic.id,
        date: sessionDate,
        durationMinutes:
          request.body.durationMinutes ??
          Math.floor((request.body.durationSeconds ?? 0) / 60),
        durationSeconds:
          request.body.durationSeconds ??
          (request.body.durationMinutes ?? 0) * 60,
        notes: request.body.notes?.trim() ?? "",
        kind: request.body.kind,
      });
      const updatedTopic = await options.contentStore.updateTopic(
        userId,
        topic.id,
        request.body.kind === "review"
          ? {
              status: "studied",
              reviewDueAt: nextReviewDate(),
            }
          : topic.status === "studied"
            ? {}
            : { status: "in_progress" },
        contestId,
      );
      return reply.code(201).send({ session, topic: updatedTopic });
    },
  );

  app.delete<{ Params: { sessionId: string } }>(
    "/api/planning/sessions/:sessionId",
    {
      preHandler: requireAuthentication,
      schema: { params: sessionParamsSchema },
    },
    async (request, reply) => {
      const userId = request.user.sub;
      const activePlan = await options.planningStore.getActivePlan(
        userId,
        await currentContestId(request),
      );
      const deleted = await options.planningStore.deleteSession(
        userId,
        activePlan.id,
        request.params.sessionId,
      );
      if (!deleted) {
        return reply.code(404).send({
          error: "Sessão não encontrada neste planejamento.",
        });
      }
      return { deleted: true };
    },
  );

  app.delete<{ Body: BulkSessionDeletionBody }>(
    "/api/planning/sessions",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          oneOf: [
            {
              type: "object",
              required: ["all"],
              additionalProperties: false,
              properties: { all: { const: true } },
            },
            {
              type: "object",
              required: ["sessionIds"],
              additionalProperties: false,
              properties: {
                sessionIds: {
                  type: "array",
                  minItems: 1,
                  maxItems: 500,
                  uniqueItems: true,
                  items: {
                    type: "string",
                    pattern: "^[a-fA-F0-9]{24}$",
                  },
                },
              },
            },
          ],
        },
      },
    },
    async (request) => {
      const userId = request.user.sub;
      const activePlan = await options.planningStore.getActivePlan(
        userId,
        await currentContestId(request),
      );
      const weekStart = startOfWeek(new Date());
      const weekEnd = new Date(
        Date.parse(`${weekStart}T00:00:00.000Z`) + 6 * 24 * 60 * 60 * 1000,
      )
        .toISOString()
        .slice(0, 10);
      const deletedCount = await options.planningStore.deleteSessions(
        userId,
        activePlan.id,
        weekStart,
        weekEnd,
        "sessionIds" in request.body ? request.body.sessionIds : undefined,
      );
      return { deletedCount };
    },
  );

  app.post<{ Body: SubjectBody }>(
    "/api/subjects",
    {
      preHandler: requireAuthentication,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 120 },
            description: { type: "string", maxLength: 2000 },
          },
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ error: "Informe o nome da disciplina." });
      }
      const subject = await options.contentStore.createSubject(
        request.user.sub,
        {
          name,
          description: request.body.description?.trim() ?? "",
        },
        await currentContestId(request),
      );
      return reply.code(201).send(subject);
    },
  );

  app.patch<{ Params: { subjectId: string }; Body: SubjectUpdateBody }>(
    "/api/subjects/:subjectId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: subjectParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 120 },
            description: { type: "string", maxLength: 2000 },
            archived: { type: "boolean" },
            notes: { type: "string", maxLength: 20_000 },
          },
        },
      },
    },
    async (request, reply) => {
      const input: Parameters<ContentStore["updateSubject"]>[2] = {
        ...request.body,
      };
      if (input.name !== undefined) {
        input.name = input.name.trim();
        if (!input.name) {
          return reply
            .code(400)
            .send({ error: "Informe o nome da disciplina." });
        }
      }
      if (input.description !== undefined) {
        input.description = input.description.trim();
      }
      const subject = await options.contentStore.updateSubject(
        request.user.sub,
        request.params.subjectId,
        input,
        await currentContestId(request),
      );
      if (!subject) {
        return reply.code(404).send({ error: "Disciplina não encontrada." });
      }
      return subject;
    },
  );

  app.delete<{ Params: { subjectId: string } }>(
    "/api/subjects/:subjectId",
    {
      preHandler: requireAuthentication,
      schema: { params: subjectParamsSchema },
    },
    async (request, reply) => {
      const result = await options.contentStore.deleteSubject(
        request.user.sub,
        request.params.subjectId,
        await currentContestId(request),
      );
      if (!result) {
        return reply.code(404).send({ error: "Disciplina não encontrada." });
      }
      await options.questionStore.deleteBySubject(
        request.user.sub,
        request.params.subjectId,
        await currentContestId(request),
      );
      return { deleted: true, ...result };
    },
  );

  app.post<{ Params: { subjectId: string }; Body: TopicBody }>(
    "/api/subjects/:subjectId/topics",
    {
      preHandler: requireAuthentication,
      schema: {
        params: subjectParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["name"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 160 },
            description: { type: "string", maxLength: 4000 },
            status: { type: "string", enum: studyStatuses },
            estimatedMinutes: {
              anyOf: [
                { type: "null" },
                { type: "integer", minimum: 1, maximum: 480 },
              ],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const name = request.body.name.trim();
      if (!name) {
        return reply.code(400).send({ error: "Informe o nome do tópico." });
      }
      const input: TopicInput = {
        name,
        description: request.body.description?.trim() ?? "",
        status: request.body.status ?? "not_started",
        estimatedMinutes: request.body.estimatedMinutes ?? null,
      };
      const topic = await options.contentStore.createTopic(
        request.user.sub,
        request.params.subjectId,
        input,
        await currentContestId(request),
      );
      if (!topic) {
        return reply.code(404).send({
          error: "Disciplina não encontrada ou arquivada.",
        });
      }
      return reply.code(201).send(topic);
    },
  );

  app.patch<{ Params: { topicId: string }; Body: TopicUpdateBody }>(
    "/api/topics/:topicId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          properties: {
            name: { type: "string", minLength: 1, maxLength: 160 },
            description: { type: "string", maxLength: 4000 },
            status: { type: "string", enum: studyStatuses },
            position: { type: "integer", minimum: 0, maximum: 999_999 },
            notes: { type: "string", maxLength: 20_000 },
            estimatedMinutes: {
              anyOf: [
                { type: "null" },
                { type: "integer", minimum: 1, maximum: 480 },
              ],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const input: Parameters<ContentStore["updateTopic"]>[2] = {
        ...request.body,
      };
      if (input.name !== undefined) {
        input.name = input.name.trim();
        if (!input.name) {
          return reply.code(400).send({ error: "Informe o nome do tópico." });
        }
      }
      if (input.description !== undefined) {
        input.description = input.description.trim();
      }
      if (input.status === "studied") {
        input.reviewDueAt = nextReviewDate();
      } else if (input.status === "review_pending") {
        input.reviewDueAt = new Date();
      } else if (input.status !== undefined) {
        input.reviewDueAt = null;
      }
      const topic = await options.contentStore.updateTopic(
        request.user.sub,
        request.params.topicId,
        input,
        await currentContestId(request),
      );
      if (!topic) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }
      return topic;
    },
  );

  app.post<{ Params: { topicId: string }; Body: TopicReviewScheduleBody }>(
    "/api/topics/:topicId/review-schedule",
    {
      preHandler: requireAuthentication,
      schema: {
        params: topicParamsSchema,
        body: {
          type: "object",
          additionalProperties: false,
          required: ["dueAt"],
          properties: {
            dueAt: {
              anyOf: [{ type: "null" }, { type: "string", maxLength: 40 }],
            },
          },
        },
      },
    },
    async (request, reply) => {
      const dueAt =
        request.body.dueAt === null ? null : new Date(request.body.dueAt);
      if (dueAt && Number.isNaN(dueAt.getTime())) {
        return reply
          .code(400)
          .send({ error: "A próxima revisão informada é inválida." });
      }
      const topic = await options.contentStore.updateTopic(
        request.user.sub,
        request.params.topicId,
        {
          status:
            dueAt && dueAt.getTime() <= Date.now()
              ? "review_pending"
              : "studied",
          reviewDueAt: dueAt,
        },
        await currentContestId(request),
      );
      if (!topic) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }
      return topic;
    },
  );

  app.delete<{ Params: { topicId: string } }>(
    "/api/topics/:topicId",
    {
      preHandler: requireAuthentication,
      schema: { params: topicParamsSchema },
    },
    async (request, reply) => {
      const result = await options.contentStore.deleteTopic(
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      if (!result) {
        return reply.code(404).send({ error: "Tópico não encontrado." });
      }
      await options.questionStore.deleteByTopic(
        request.user.sub,
        request.params.topicId,
        await currentContestId(request),
      );
      return { deleted: true, ...result };
    },
  );

  app.post<{ Params: { subjectId: string }; Body: MaterialBody }>(
    "/api/subjects/:subjectId/materials",
    {
      preHandler: requireAuthentication,
      schema: {
        params: subjectParamsSchema,
        body: materialBodySchema(),
      },
    },
    async (request, reply) => {
      const input = materialInput(request.body);
      const validationError = validateMaterial(input);
      if (validationError)
        return reply.code(400).send({ error: validationError });

      const material = await options.contentStore.createMaterial(
        request.user.sub,
        request.params.subjectId,
        input,
        await currentContestId(request),
      );
      if (!material) {
        return reply.code(404).send({
          error: "Disciplina ou tópico não encontrado.",
        });
      }
      return reply.code(201).send(material);
    },
  );

  app.patch<{ Params: { materialId: string }; Body: MaterialBody }>(
    "/api/materials/:materialId",
    {
      preHandler: requireAuthentication,
      schema: {
        params: materialParamsSchema,
        body: materialBodySchema(),
      },
    },
    async (request, reply) => {
      const input = materialInput(request.body);
      const validationError = validateMaterial(input);
      if (validationError)
        return reply.code(400).send({ error: validationError });

      const material = await options.contentStore.updateMaterial(
        request.user.sub,
        request.params.materialId,
        input,
        await currentContestId(request),
      );
      if (!material) {
        return reply.code(404).send({
          error: "Material ou tópico associado não encontrado.",
        });
      }
      return material;
    },
  );

  app.delete<{ Params: { materialId: string } }>(
    "/api/materials/:materialId",
    {
      preHandler: requireAuthentication,
      schema: { params: materialParamsSchema },
    },
    async (request, reply) => {
      const deleted = await options.contentStore.deleteMaterial(
        request.user.sub,
        request.params.materialId,
        await currentContestId(request),
      );
      if (!deleted) {
        return reply.code(404).send({ error: "Material não encontrado." });
      }
      return { deleted: true };
    },
  );

  return app;
}

function materialBodySchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["title", "type"],
    properties: {
      topicId: { type: ["string", "null"], maxLength: 64 },
      title: { type: "string", minLength: 1, maxLength: 200 },
      type: { type: "string", enum: materialTypes },
      url: { type: "string", maxLength: 2048 },
      text: { type: "string", maxLength: 20_000 },
      professor: { type: "string", maxLength: 200 },
      thumbnailUrl: { type: "string", maxLength: 2048 },
    },
  } as const;
}

function materialInput(body: MaterialBody): MaterialInput {
  return {
    topicId: body.topicId ?? null,
    title: body.title.trim(),
    type: body.type,
    url: body.url?.trim() ?? "",
    text: body.text?.trim() ?? "",
    professor: body.professor?.trim() ?? "",
    thumbnailUrl: body.thumbnailUrl?.trim() ?? "",
  };
}

function validateMaterial(input: MaterialInput): string | null {
  if (!input.title) return "Informe o título do material.";
  if ((input.type === "video" || input.type === "law") && !input.url) {
    return input.type === "video"
      ? "Informe o link da videoaula."
      : "Informe o link da lei ou norma.";
  }
  if (!input.url && !input.text) {
    return "Informe um link ou um texto para o material.";
  }
  if (input.url && !validHttpUrl(input.url)) {
    return "O link precisa ser um endereço HTTP ou HTTPS válido.";
  }
  if (input.thumbnailUrl && !validHttpUrl(input.thumbnailUrl)) {
    return "O link da miniatura precisa ser um endereço HTTP ou HTTPS válido.";
  }
  return null;
}

function questionBodySchema() {
  return {
    type: "object",
    additionalProperties: false,
    required: ["topicId", "statement", "options", "correctOption", "source"],
    properties: {
      topicId: { type: "string", minLength: 1, maxLength: 64 },
      statement: { type: "string", minLength: 1, maxLength: 20_000 },
      options: {
        type: "array",
        minItems: 2,
        maxItems: 6,
        items: { type: "string", minLength: 1, maxLength: 2000 },
      },
      correctOption: { type: "integer", minimum: 0, maximum: 5 },
      explanation: { type: "string", maxLength: 10_000 },
      source: {
        type: "object",
        additionalProperties: false,
        required: ["name", "url"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 120 },
          url: { type: "string", maxLength: 2048 },
          exam: { type: "string", maxLength: 200 },
          board: { type: "string", maxLength: 120 },
          role: { type: "string", maxLength: 160 },
          year: {
            anyOf: [
              { type: "null" },
              { type: "integer", minimum: 1900, maximum: 2200 },
            ],
          },
          number: { type: "string", maxLength: 32 },
        },
      },
      status: { type: "string", enum: validQuestionStatuses },
      statusNote: { type: "string", maxLength: 1000 },
    },
  } as const;
}

function questionInput(body: QuestionBody): StudyQuestionInput {
  return {
    topicId: body.topicId.trim(),
    statement: body.statement.trim(),
    options: body.options.map((option) => option.trim()),
    correctOption: body.correctOption,
    explanation: body.explanation?.trim() ?? "",
    source: {
      name: body.source.name.trim(),
      url: body.source.url.trim(),
      exam: body.source.exam?.trim() ?? "",
      board: body.source.board?.trim() ?? "",
      role: body.source.role?.trim() ?? "",
      year: body.source.year ?? null,
      number: body.source.number?.trim() ?? "",
    },
    status: body.status ?? "active",
    statusNote: body.statusNote?.trim() ?? "",
  };
}

function validateQuestion(input: StudyQuestionInput): string | null {
  if (!input.statement) return "Informe o enunciado da questão.";
  if (
    input.options.length < 2 ||
    input.options.some((option) => option.length === 0)
  ) {
    return "Informe pelo menos duas alternativas e preencha todas.";
  }
  if (
    new Set(input.options.map((option) => normalizeText(option))).size !==
    input.options.length
  ) {
    return "As alternativas não podem ser repetidas.";
  }
  if (
    !Number.isInteger(input.correctOption) ||
    input.correctOption < 0 ||
    input.correctOption >= input.options.length
  ) {
    return "Selecione uma alternativa correta válida.";
  }
  if (!input.source.name) return "Informe a fonte da questão.";
  if (!input.source.url && input.source.name !== generatedQuestionSourceName) {
    return "Informe o link da fonte da questão.";
  }
  if (input.source.url && !validHttpUrl(input.source.url)) {
    return "A fonte precisa de um endereço HTTP ou HTTPS válido.";
  }
  if (!validQuestionStatuses.includes(input.status)) {
    return "Selecione uma situação válida para a questão.";
  }
  return null;
}
