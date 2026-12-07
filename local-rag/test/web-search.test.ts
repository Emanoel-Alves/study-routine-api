import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { searchOfficialSources } from "../src/web-search.ts";

describe("official Brazilian web search", () => {
  it("restricts results to configured government and legislative domains", async () => {
    let searchQuery = "";
    const sources = await searchOfficialSources(
      "governança pública",
      async (query) => {
        searchQuery = query;
        return [
          {
            title: "Portal gov.br",
            url: "https://www.gov.br/gestao",
            description: "Informações oficiais.",
          },
          {
            title: "Planalto",
            url: "https://www.planalto.gov.br/legislacao",
            description: "Legislação federal.",
          },
          {
            title: "Domínio falso",
            url: "https://gov.br.attacker.example/documento",
            description: "Não é fonte oficial.",
          },
          {
            title: "Site genérico",
            url: "https://example.com/estudo",
            description: "Não é fonte oficial.",
          },
        ];
      },
    );

    assert.match(searchQuery, /site:gov\.br/);
    assert.match(searchQuery, /site:planalto\.gov\.br/);
    assert.match(searchQuery, /site:camara\.leg\.br/);
    assert.deepEqual(
      sources.map(({ url }) => url),
      ["https://www.gov.br/gestao", "https://www.planalto.gov.br/legislacao"],
    );
  });
});
