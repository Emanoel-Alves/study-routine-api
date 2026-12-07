import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deduplicateGeneratedFlashcards,
  deduplicateGeneratedQuestions,
} from "../src/questions.ts";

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

  it("filters duplicate flashcards by question and keeps new concepts", () => {
    const existing = [
      "Qual é a principal diferença conceitual entre ETL e ELT?",
    ];
    const candidates = [
      {
        question:
          "Qual a diferença conceitual principal entre os processos ETL e ELT?",
        answer: "A ordem de transformação.",
      },
      {
        question: "O que caracteriza a segunda forma normal?",
        answer: "Ausência de dependência parcial.",
      },
    ];

    assert.deepEqual(deduplicateGeneratedFlashcards(candidates, existing), [
      candidates[1],
    ]);
  });
});
