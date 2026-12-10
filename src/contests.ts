import { ObjectId, type Collection, type MongoClient } from "mongodb";

export interface Contest {
  id: string;
  name: string;
  createdAt: Date;
  registrationDeadline: string | null;
  examDate: string | null;
}

export interface ContestUpdate {
  name?: string;
  registrationDeadline?: string | null;
  examDate?: string | null;
}

export type DeleteContestResult = "deleted" | "not-found" | "last-contest";

export interface ContestList {
  contests: Contest[];
  activeContestId: string;
}

export interface ContestStore {
  listForUser(userId: string): Promise<ContestList>;
  createForUser(userId: string, name: string): Promise<Contest | null>;
  updateForUser(
    userId: string,
    contestId: string,
    input: ContestUpdate,
  ): Promise<Contest | null>;
  deleteForUser(
    userId: string,
    contestId: string,
  ): Promise<DeleteContestResult>;
  activateForUser(userId: string, contestId: string): Promise<Contest | null>;
  getContestId(userId: string, requestedId?: string): Promise<string>;
}

export class ContestAccessError extends Error {
  readonly statusCode = 403;

  constructor() {
    super("O concurso selecionado não pertence à sua conta.");
    this.name = "ContestAccessError";
  }
}

interface ContestDocument {
  _id: string;
  userId: string;
  name: string;
  nameKey: string;
  migrationComplete?: boolean;
  registrationDeadline?: string | null;
  examDate?: string | null;
  createdAt: Date;
}

interface ActiveContestDocument {
  _id: string;
  userId: string;
  contestId: string;
  updatedAt: Date;
}

export class MongoContestStore implements ContestStore {
  private readonly contests: Collection<ContestDocument>;
  private readonly activeContests: Collection<ActiveContestDocument>;
  private readonly topics: Collection<{
    _id: ObjectId;
    userId: string;
    contestId?: string;
  }>;
  private readonly studySessions: Collection<{
    userId: string;
    topicId: string;
  }>;
  private readonly legacyPlanOverrides: Collection<{
    userId: string;
    topicId: string;
  }>;
  private readonly userCollections: Collection<{
    userId: string;
    contestId?: string;
  }>[];

  constructor(client: MongoClient, databaseName?: string) {
    const database =
      databaseName === undefined ? client.db() : client.db(databaseName);
    this.contests = database.collection<ContestDocument>("contests");
    this.activeContests =
      database.collection<ActiveContestDocument>("active_contests");
    this.topics = database.collection("topics");
    this.studySessions = database.collection("study_sessions");
    this.legacyPlanOverrides = database.collection("plan_overrides");
    this.userCollections = [
      database.collection("subjects"),
      database.collection("topics"),
      database.collection("materials"),
      database.collection("questions"),
      database.collection("study_plans"),
      database.collection("study_plan_overrides"),
      database.collection("study_plan_states"),
    ];
  }

  async ensureIndexes(): Promise<void> {
    await Promise.all([
      this.contests.createIndex({ userId: 1, nameKey: 1 }, { unique: true }),
      this.contests.createIndex({ userId: 1, createdAt: 1 }),
    ]);
  }

  async listForUser(userId: string): Promise<ContestList> {
    let documents = await this.contests
      .find({ userId })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();
    const defaultId = `${userId}:default`;
    if (
      documents.length === 0 ||
      documents.some((contest) => contest._id === defaultId)
    ) {
      await this.ensureDefaultContest(userId);
      documents = await this.contests
        .find({ userId })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
    }
    const active = await this.activeContests.findOne({ _id: userId });
    const activeContestId =
      active && documents.some((contest) => contest._id === active.contestId)
        ? active.contestId
        : (documents[0]?._id ?? defaultId);

    if (activeContestId !== active?.contestId) {
      await this.activeContests.updateOne(
        { _id: userId },
        {
          $set: {
            userId,
            contestId: activeContestId,
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
    }

    return {
      contests: documents.map(toContest),
      activeContestId,
    };
  }

  async createForUser(userId: string, name: string): Promise<Contest | null> {
    await this.listForUser(userId);
    const trimmedName = name.trim();
    const nameKey = normalizeName(trimmedName);
    if (!trimmedName || (await this.contests.findOne({ userId, nameKey }))) {
      return null;
    }

    const document: ContestDocument = {
      _id: new ObjectId().toHexString(),
      userId,
      name: trimmedName,
      nameKey,
      registrationDeadline: null,
      examDate: null,
      createdAt: new Date(),
    };
    try {
      await this.contests.insertOne(document);
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === 11000
      ) {
        return null;
      }
      throw error;
    }
    await this.activateForUser(userId, document._id);
    return toContest(document);
  }

  async updateForUser(
    userId: string,
    contestId: string,
    input: ContestUpdate,
  ): Promise<Contest | null> {
    const update: Partial<ContestDocument> = {};
    if (input.name !== undefined) {
      const name = input.name.trim();
      const nameKey = normalizeName(name);
      const duplicate = await this.contests.findOne({
        userId,
        nameKey,
        _id: { $ne: contestId },
      });
      if (!name || duplicate) return null;
      update.name = name;
      update.nameKey = nameKey;
    }
    if (input.registrationDeadline !== undefined) {
      update.registrationDeadline = input.registrationDeadline;
    }
    if (input.examDate !== undefined) update.examDate = input.examDate;

    try {
      const contest = await this.contests.findOneAndUpdate(
        { _id: contestId, userId },
        { $set: update },
        { returnDocument: "after" },
      );
      return contest ? toContest(contest) : null;
    } catch (error) {
      if (isDuplicateKeyError(error)) return null;
      throw error;
    }
  }

  async deleteForUser(
    userId: string,
    contestId: string,
  ): Promise<DeleteContestResult> {
    const contests = await this.contests.find({ userId }).toArray();
    const contest = contests.find((item) => item._id === contestId);
    if (!contest) return "not-found";
    if (contests.length <= 1) return "last-contest";

    const remaining = contests.find((item) => item._id !== contestId);
    if (!remaining) return "last-contest";
    const active = await this.activeContests.findOne({ _id: userId });
    const topics = await this.topics
      .find({ userId, contestId })
      .project<{ _id: ObjectId }>({ _id: 1 })
      .toArray();
    const topicIds = topics.map((topic) => topic._id.toHexString());

    await Promise.all([
      ...this.userCollections.map((collection) =>
        collection.deleteMany({ userId, contestId }),
      ),
      this.studySessions.deleteMany({
        userId,
        topicId: { $in: topicIds },
      }),
      this.legacyPlanOverrides.deleteMany({
        userId,
        topicId: { $in: topicIds },
      }),
    ]);
    await this.contests.deleteOne({ _id: contestId, userId });
    if (active?.contestId === contestId) {
      await this.activeContests.updateOne(
        { _id: userId },
        {
          $set: {
            userId,
            contestId: remaining._id,
            updatedAt: new Date(),
          },
        },
        { upsert: true },
      );
    }
    return "deleted";
  }

  async activateForUser(
    userId: string,
    contestId: string,
  ): Promise<Contest | null> {
    const contest = await this.contests.findOne({ _id: contestId, userId });
    if (!contest) return null;
    await this.activeContests.updateOne(
      { _id: userId },
      {
        $set: { userId, contestId, updatedAt: new Date() },
      },
      { upsert: true },
    );
    return toContest(contest);
  }

  async getContestId(userId: string, requestedId?: string): Promise<string> {
    const contestList = await this.listForUser(userId);
    const contestId = requestedId || contestList.activeContestId;
    if (!contestList.contests.some((contest) => contest.id === contestId)) {
      throw new ContestAccessError();
    }
    return contestId;
  }

  private async ensureDefaultContest(userId: string): Promise<string> {
    const id = `${userId}:default`;
    const now = new Date();
    try {
      await this.contests.updateOne(
        { _id: id },
        {
          $setOnInsert: {
            _id: id,
            userId,
            name: "UFC — Pré-edital",
            nameKey: normalizeName("UFC — Pré-edital"),
            migrationComplete: false,
            createdAt: now,
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }

    const defaultContest = await this.contests.findOne({ _id: id });
    if (!defaultContest) {
      throw new Error("Não foi possível carregar o concurso padrão.");
    }
    if (!defaultContest.migrationComplete) {
      await Promise.all(
        this.userCollections.map((collection) =>
          collection.updateMany(
            { userId, contestId: { $exists: false } },
            { $set: { contestId: id } },
          ),
        ),
      );
      await this.contests.updateOne(
        { _id: id },
        { $set: { migrationComplete: true } },
      );
    }
    return id;
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}

function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function toContest(document: ContestDocument): Contest {
  return {
    id: document._id,
    name: document.name,
    createdAt: document.createdAt,
    registrationDeadline: document.registrationDeadline ?? null,
    examDate: document.examDate ?? null,
  };
}
