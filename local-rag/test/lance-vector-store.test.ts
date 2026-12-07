import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { LanceVectorStore } from "../src/lance-vector-store.ts";
import type { RagChunk } from "../src/types.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("LanceVectorStore", () => {
  it("persists data and filters search by owner, topic, and allowed materials", async () => {
    const databasePath = await mkdtemp(join(tmpdir(), "study-routine-rag-"));
    temporaryDirectories.push(databasePath);
    const firstStore = new LanceVectorStore(databasePath);
    const chunk = createChunk("user-1", "topic-1", "material-1");

    await firstStore.replaceMaterialChunks(
      chunk.userId,
      chunk.topicId,
      chunk.materialId,
      [chunk],
    );
    await firstStore.replaceMaterialChunks("user-2", "topic-1", "material-2", [
      createChunk("user-2", "topic-1", "material-2"),
    ]);

    const restartedStore = new LanceVectorStore(databasePath);
    const results = await restartedStore.search(
      [1, 0],
      "user-1",
      "topic-1",
      ["material-1"],
      3,
    );

    assert.equal(results.length, 1);
    assert.equal(results[0]?.materialId, "material-1");
    assert.equal(results[0]?.text, "Texto autorizado.");

    await restartedStore.pruneTopic("user-1", "topic-1", []);
    const clearedResults = await restartedStore.search(
      [1, 0],
      "user-1",
      "topic-1",
      ["material-1"],
      3,
    );
    assert.deepEqual(clearedResults, []);
  });
});

function createChunk(
  userId: string,
  topicId: string,
  materialId: string,
): RagChunk {
  return {
    userId,
    topicId,
    materialId,
    title: "Fonte de estudo",
    url: `https://example.com/${materialId}`,
    text: userId === "user-1" ? "Texto autorizado." : "Outro usuário.",
    chunkIndex: 0,
    vector: [1, 0],
  };
}
