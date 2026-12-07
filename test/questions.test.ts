import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deduplicateGeneratedQuestions } from "../src/questions.ts";

describe("generated question deduplication", () => {
  it("filters a reworded duplicate of an existing question", () => {
    const existingQuestions = [
      {
        statement:
          "Qual é a principal diferença conceitual entre o processamento de dados via ETL e via ELT?",
      },
    ];
    const candidates = [
      {
        statement:
          "Qual é a principal diferença conceitual na ordem das etapas entre o processo ETL e o processo ELT?",
      },
      {
        statement:
          "Quais são as desvantagens da transformação de dados em ELT?",
      },
    ];

    assert.deepEqual(
      deduplicateGeneratedQuestions(candidates, existingQuestions),
      [candidates[1]],
    );
  });

  it("filters duplicates within the same generated batch", () => {
    const candidates = [
      { statement: "Qual princípio limita a atuação da Administração?" },
      {
        statement:
          "Qual é o princípio que limita a atuação da Administração Pública?",
      },
    ];

    assert.deepEqual(deduplicateGeneratedQuestions(candidates, []), [
      candidates[0],
    ]);
  });
});
