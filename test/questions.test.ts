import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  deduplicateGeneratedFlashcards,
  deduplicateGeneratedQuestions,
  findGeneratedQuestionSource,
  linkGeneratedQuestionCitations,
} from "../src/questions.ts";

describe("generated question citations", () => {
  it("links numbered citations to their matching HTTP source", () => {
    const explanation = linkGeneratedQuestionCitations(
      "A análise está descrita em [2].",
      [
        { url: "https://example.com/first" },
        { url: "https://example.com/second" },
      ],
    );

    assert.equal(
      explanation,
      "A análise está descrita em [[2]](<https://example.com/second>).",
    );
  });

  it("leaves citations without a valid source URL as plain text", () => {
    const explanation = linkGeneratedQuestionCitations("Veja [1] e [2].", [
      { url: "" },
    ]);

    assert.equal(explanation, "Veja [1] e [2].");
  });

  it("uses a cited source in the question source link", () => {
    const source = findGeneratedQuestionSource("Baseado em [2].", [
      { title: "Primeira fonte", url: "https://example.com/first" },
      { title: "Segunda fonte", url: "https://example.com/second" },
    ]);

    assert.deepEqual(source, {
      title: "Segunda fonte",
      url: "https://example.com/second",
    });
  });

  it("does not link to an unrelated source when the cited source has no URL", () => {
    const source = findGeneratedQuestionSource("Baseado em [2].", [
      { title: "Primeira fonte", url: "https://example.com/first" },
      { title: "Anotações anexadas", url: "" },
    ]);

    assert.equal(source, null);
  });

  it("uses the top-ranked source when the explanation has no citation marker", () => {
    const source = findGeneratedQuestionSource("Explicação sem referência.", [
      { title: "Fonte mais relevante", url: "https://example.com/top" },
      { title: "Outra fonte", url: "https://example.com/other" },
    ]);

    assert.deepEqual(source, {
      title: "Fonte mais relevante",
      url: "https://example.com/top",
    });
  });
});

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
