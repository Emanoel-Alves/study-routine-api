import { ObjectId, type Collection, type MongoClient } from "mongodb";

export type QuestionStatus = "active" | "annulled" | "outdated";
export const validQuestionStatuses = [
  "active",
  "annulled",
  "outdated",
] as const;

export interface QuestionSource {
  name: string;
  url: string;
  exam: string;
  board: string;
  role: string;
  year: number | null;
  number: string;
}

export interface StudyQuestion {
  id: string;
  subjectId: string;
  topicId: string;
  statement: string;
  options: string[];
  correctOption: number;
  explanation: string;
  source: QuestionSource;
  status: QuestionStatus;
  statusNote: string;
  attempts: QuestionAttempt[];
  createdAt: Date;
  updatedAt: Date;
}

export interface QuestionAttempt {
  selectedOption: number;
  isCorrect: boolean;
  attemptedAt: Date;
}

export interface StudyQuestionInput {
  topicId: string;
  statement: string;
  options: string[];
  correctOption: number;
  explanation: string;
  source: QuestionSource;
  status: QuestionStatus;
  statusNote: string;
}

const questionStopWords = new Set(
  "a ao aos as com como da das de do dos e em entre essa esse essas esses esta este estas estes foi foram isso isto ja mais mas na nas no nos num numa o os ou para pela pelas pelo pelos por qual quais quando que quem se sem ser sua suas seu seus sob sobre um uma umas uns via".split(
    " ",
  ),
);

function normalizedTerms(statement: string): Set<string> {
  const normalized = statement
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return new Set(
    normalized
      .split(/[^a-z0-9]+/)
      .filter((term) => term.length > 1 && !questionStopWords.has(term)),
  );
}

function areDuplicateTexts(first: string, second: string): boolean {
  const plainFirst = first
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  const plainSecond = second
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (plainFirst === plainSecond) return true;
  const normalizedFirst = normalizedTerms(first);
  const normalizedSecond = normalizedTerms(second);
  if (normalizedFirst.size < 3 || normalizedSecond.size < 3) return false;

  let sharedTerms = 0;
  for (const term of normalizedFirst) {
    if (normalizedSecond.has(term)) sharedTerms += 1;
  }
  const similarity =
    (2 * sharedTerms) / (normalizedFirst.size + normalizedSecond.size);
  return sharedTerms >= 3 && similarity >= 0.65;
}

export function deduplicateGeneratedQuestions<T extends { statement: string }>(
  candidates: T[],
  existingQuestions: readonly Pick<StudyQuestion, "statement">[],
): T[] {
  const knownStatements = existingQuestions.map(
    (question) => question.statement,
  );
  const uniqueQuestions: T[] = [];

  for (const candidate of candidates) {
    if (
      knownStatements.some((statement) =>
        areDuplicateTexts(candidate.statement, statement),
      )
    ) {
      continue;
    }
    knownStatements.push(candidate.statement);
    uniqueQuestions.push(candidate);
  }
  return uniqueQuestions;
}

export function linkGeneratedQuestionCitations(
  explanation: string,
  sources: readonly Pick<QuestionSource, "url">[],
): string {
  return explanation.replace(/\[(\d+)\]/g, (citation, number) => {
    const source = sources[Number(number) - 1];
    if (!source?.url || !validHttpUrl(source.url)) return citation;
    return `[[${number}]](<${new URL(source.url).href}>)`;
  });
}

export function findGeneratedQuestionSource(
  explanation: string,
  sources: readonly { title: string; url: string }[],
): { title: string; url: string } | null {
  const citedSourceIndexes = Array.from(
    explanation.matchAll(/\[(\d+)\]/g),
    (match) => Number(match[1]) - 1,
  );
  const citedSource = citedSourceIndexes
    .map((index) => sources[index])
    .find((source) => source?.url && validHttpUrl(source.url));
  if (citedSource) return citedSource;
  if (citedSourceIndexes.length > 0) return null;

  return (
    sources.find((source) => source.url && validHttpUrl(source.url)) ?? null
  );
}

export function deduplicateGeneratedFlashcards<T extends { question: string }>(
  candidates: T[],
  existingQuestions: readonly string[],
): T[] {
  const knownQuestions = [...existingQuestions];
  const uniqueCards: T[] = [];

  for (const candidate of candidates) {
    if (
      knownQuestions.some((question) =>
        areDuplicateTexts(candidate.question, question),
      )
    ) {
      continue;
    }
    knownQuestions.push(candidate.question);
    uniqueCards.push(candidate);
  }
  return uniqueCards;
}

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export interface QuestionStore {
  listQuestions(userId: string, contestId?: string): Promise<StudyQuestion[]>;
  createQuestion(
    userId: string,
    subjectId: string,
    input: StudyQuestionInput,
    contestId?: string,
  ): Promise<StudyQuestion>;
  createQuestions(
    userId: string,
    subjectId: string,
    inputs: StudyQuestionInput[],
    contestId?: string,
  ): Promise<StudyQuestion[]>;
  recordAttempt(
    userId: string,
    questionId: string,
    selectedOption: number,
    contestId?: string,
  ): Promise<QuestionAttempt | null>;
  updateQuestion(
    userId: string,
    questionId: string,
    subjectId: string,
    input: StudyQuestionInput,
    contestId?: string,
  ): Promise<StudyQuestion | null>;
  deleteQuestion(
    userId: string,
    questionId: string,
    contestId?: string,
  ): Promise<boolean>;
  deleteByTopic(
    userId: string,
    topicId: string,
    contestId?: string,
  ): Promise<void>;
  deleteBySubject(
    userId: string,
    subjectId: string,
    contestId?: string,
  ): Promise<void>;
}

interface QuestionDocument extends Omit<
  StudyQuestion,
  "id" | "subjectId" | "topicId" | "attempts"
> {
  _id: ObjectId;
  userId: string;
  contestId?: string;
  subjectId: ObjectId;
  topicId: ObjectId;
  attempts?: QuestionAttempt[];
}

export class MongoQuestionStore implements QuestionStore {
  private readonly questions: Collection<QuestionDocument>;

  constructor(client: MongoClient, databaseName?: string) {
    const database =
      databaseName === undefined ? client.db() : client.db(databaseName);
    this.questions = database.collection<QuestionDocument>("questions");
  }

  async ensureIndexes(): Promise<void> {
    await Promise.all([
      this.questions.createIndex({
        userId: 1,
        contestId: 1,
        subjectId: 1,
        createdAt: -1,
      }),
      this.questions.createIndex({ userId: 1, contestId: 1, topicId: 1 }),
    ]);
  }

  async listQuestions(
    userId: string,
    contestId?: string,
  ): Promise<StudyQuestion[]> {
    const scope = contestId === undefined ? {} : { contestId };
    const questions = await this.questions
      .find({ userId, ...scope })
      .sort({ createdAt: -1, _id: 1 })
      .toArray();
    return questions.map(toStudyQuestion);
  }

  async createQuestion(
    userId: string,
    subjectId: string,
    input: StudyQuestionInput,
    contestId?: string,
  ): Promise<StudyQuestion> {
    const scope = contestId === undefined ? {} : { contestId };
    const document: QuestionDocument = {
      _id: new ObjectId(),
      userId,
      ...scope,
      subjectId: new ObjectId(subjectId),
      topicId: new ObjectId(input.topicId),
      statement: input.statement,
      options: input.options,
      correctOption: input.correctOption,
      explanation: input.explanation,
      source: input.source,
      status: input.status,
      statusNote: input.statusNote,
      attempts: [],
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await this.questions.insertOne(document);
    return toStudyQuestion(document);
  }

  async createQuestions(
    userId: string,
    subjectId: string,
    inputs: StudyQuestionInput[],
    contestId?: string,
  ): Promise<StudyQuestion[]> {
    if (inputs.length === 0) return [];
    const scope = contestId === undefined ? {} : { contestId };
    const now = new Date();
    const documents: QuestionDocument[] = inputs.map((input) => ({
      _id: new ObjectId(),
      userId,
      ...scope,
      subjectId: new ObjectId(subjectId),
      topicId: new ObjectId(input.topicId),
      statement: input.statement,
      options: input.options,
      correctOption: input.correctOption,
      explanation: input.explanation,
      source: input.source,
      status: input.status,
      statusNote: input.statusNote,
      attempts: [],
      createdAt: now,
      updatedAt: now,
    }));
    await this.questions.insertMany(documents, { ordered: true });
    return documents.map(toStudyQuestion);
  }

  async recordAttempt(
    userId: string,
    questionId: string,
    selectedOption: number,
    contestId?: string,
  ): Promise<QuestionAttempt | null> {
    const id = toObjectId(questionId);
    if (!id) return null;
    const scope = contestId === undefined ? {} : { contestId };
    const question = await this.questions.findOne({
      _id: id,
      userId,
      ...scope,
    });
    if (
      !question ||
      question.status !== "active" ||
      !Number.isInteger(selectedOption) ||
      selectedOption < 0 ||
      selectedOption >= question.options.length
    ) {
      return null;
    }

    const attempt: QuestionAttempt = {
      selectedOption,
      isCorrect: selectedOption === question.correctOption,
      attemptedAt: new Date(),
    };
    const updated = await this.questions.findOneAndUpdate(
      { _id: id, userId, ...scope },
      { $push: { attempts: attempt } },
      { returnDocument: "after" },
    );
    return updated === null ? null : attempt;
  }

  async updateQuestion(
    userId: string,
    questionId: string,
    subjectId: string,
    input: StudyQuestionInput,
    contestId?: string,
  ): Promise<StudyQuestion | null> {
    const id = toObjectId(questionId);
    if (!id) return null;
    const scope = contestId === undefined ? {} : { contestId };
    const result = await this.questions.findOneAndUpdate(
      { _id: id, userId, ...scope },
      {
        $set: {
          subjectId: new ObjectId(subjectId),
          topicId: new ObjectId(input.topicId),
          statement: input.statement,
          options: input.options,
          correctOption: input.correctOption,
          explanation: input.explanation,
          source: input.source,
          status: input.status,
          statusNote: input.statusNote,
          updatedAt: new Date(),
        },
      },
      { returnDocument: "after" },
    );
    return result === null ? null : toStudyQuestion(result);
  }

  async deleteQuestion(
    userId: string,
    questionId: string,
    contestId?: string,
  ): Promise<boolean> {
    const id = toObjectId(questionId);
    if (!id) return false;
    const scope = contestId === undefined ? {} : { contestId };
    const result = await this.questions.deleteOne({
      _id: id,
      userId,
      ...scope,
    });
    return result.deletedCount === 1;
  }

  async deleteByTopic(
    userId: string,
    topicId: string,
    contestId?: string,
  ): Promise<void> {
    const id = toObjectId(topicId);
    if (!id) return;
    const scope = contestId === undefined ? {} : { contestId };
    await this.questions.deleteMany({ userId, topicId: id, ...scope });
  }

  async deleteBySubject(
    userId: string,
    subjectId: string,
    contestId?: string,
  ): Promise<void> {
    const id = toObjectId(subjectId);
    if (!id) return;
    const scope = contestId === undefined ? {} : { contestId };
    await this.questions.deleteMany({
      userId,
      subjectId: id,
      ...scope,
    });
  }
}

function toObjectId(value: string): ObjectId | null {
  return ObjectId.isValid(value) ? new ObjectId(value) : null;
}

function toStudyQuestion(document: QuestionDocument): StudyQuestion {
  return {
    id: document._id.toHexString(),
    subjectId: document.subjectId.toHexString(),
    topicId: document.topicId.toHexString(),
    statement: document.statement,
    options: document.options,
    correctOption: document.correctOption,
    explanation: document.explanation,
    source: document.source,
    status: document.status,
    statusNote: document.statusNote,
    attempts: document.attempts ?? [],
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}
