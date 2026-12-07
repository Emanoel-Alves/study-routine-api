import * as lancedb from "@lancedb/lancedb";
import type { RagChunk, RetrievedChunk, VectorSearch } from "./types.ts";

const tableName = "study_chunks";

export class LanceVectorStore implements VectorSearch {
  private readonly dbPromise: Promise<lancedb.Connection>;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(databasePath: string) {
    this.dbPromise = lancedb.connect(databasePath);
  }

  pruneTopic(
    userId: string,
    topicId: string,
    materialIds: string[],
  ): Promise<void> {
    const operation = this.mutationQueue.then(async () => {
      const database = await this.dbPromise;
      if (!(await database.tableNames()).includes(tableName)) return;
      const allowedMaterials =
        materialIds.length > 0
          ? ` AND materialId NOT IN (${materialIds.map(sqlString).join(", ")})`
          : "";
      const table = await database.openTable(tableName);
      await table.delete(
        `userId = ${sqlString(userId)} AND topicId = ${sqlString(topicId)}${allowedMaterials}`,
      );
    });
    this.mutationQueue = operation.catch(() => undefined);
    return operation;
  }

  async search(
    vector: number[],
    userId: string,
    topicId: string,
    materialIds: string[],
    limit: number,
  ): Promise<RetrievedChunk[]> {
    if (materialIds.length === 0) return [];
    const database = await this.dbPromise;
    if (!(await database.tableNames()).includes(tableName)) return [];

    const table = await database.openTable(tableName);
    const materialFilter = materialIds.map(sqlString).join(", ");
    const rows = await table
      .vectorSearch(vector)
      .where(
        `userId = ${sqlString(userId)} AND topicId = ${sqlString(topicId)} AND materialId IN (${materialFilter})`,
      )
      .limit(limit)
      .toArray();
    return rows.map((row) => ({
      userId: String(row.userId),
      topicId: String(row.topicId),
      materialId: String(row.materialId),
      title: String(row.title),
      url: String(row.url),
      text: String(row.text),
      chunkIndex: Number(row.chunkIndex),
    }));
  }

  replaceMaterialChunks(
    userId: string,
    topicId: string,
    materialId: string,
    chunks: RagChunk[],
  ): Promise<void> {
    const operation = this.mutationQueue.then(async () => {
      const database = await this.dbPromise;
      const tableExists = (await database.tableNames()).includes(tableName);
      const rows = chunks.map((chunk): Record<string, unknown> => ({
        ...chunk,
      }));
      if (tableExists) {
        const table = await database.openTable(tableName);
        await table.delete(
          `userId = ${sqlString(userId)} AND topicId = ${sqlString(topicId)} AND materialId = ${sqlString(materialId)}`,
        );
        if (rows.length > 0) await table.add(rows);
        return;
      }
      if (rows.length > 0) {
        await database.createTable(tableName, rows);
      }
    });
    this.mutationQueue = operation.catch(() => undefined);
    return operation;
  }
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
