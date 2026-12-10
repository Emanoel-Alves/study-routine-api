import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UrlMaterialExtractor } from "../src/material-extractor.ts";

const publicAddress = [{ address: "93.184.216.34", family: 4 }];

describe("URL material extraction", () => {
  it("extracts readable text from an HTML link", async () => {
    const extractor = new UrlMaterialExtractor({
      fetch: async () =>
        new Response(
          "<html><body><nav>Menu</nav><article><h1>Decreto</h1><p>Artigo primeiro do documento.</p></article><script>ignorado()</script></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        ),
      resolveHost: async () => publicAddress,
    });

    const text = await extractor.extract("https://example.com/decreto");

    assert.match(text, /Artigo primeiro do documento/);
    assert.doesNotMatch(text, /ignorado/);
  });

  it("follows a public HTTPS-to-HTTP redirect such as a DOI destination", async () => {
    const requestedUrls: string[] = [];
    const extractor = new UrlMaterialExtractor({
      fetch: async (url) => {
        requestedUrls.push(url);
        if (url === "https://doi.org/10.0000/example") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://example.com/article" },
          });
        }
        return new Response(
          "<html><article><p>Texto acadêmico acessível.</p></article></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
      resolveHost: async () => publicAddress,
    });

    const text = await extractor.extract("https://doi.org/10.0000/example");

    assert.match(text, /Texto acadêmico acessível/);
    assert.deepEqual(requestedUrls, [
      "https://doi.org/10.0000/example",
      "http://example.com/article",
    ]);
  });

  it("extracts text from a PDF link", async () => {
    const extractor = new UrlMaterialExtractor({
      fetch: async () =>
        new Response(createPdf("Texto do decreto"), {
          headers: { "content-type": "application/pdf" },
        }),
      resolveHost: async () => publicAddress,
    });

    const text = await extractor.extract("https://example.com/decreto.pdf");

    assert.match(text, /Texto do decreto/);
  });

  it("blocks private IPs before making a request", async () => {
    let fetched = false;
    const extractor = new UrlMaterialExtractor({
      fetch: async () => {
        fetched = true;
        return new Response("unexpected");
      },
      resolveHost: async () => [{ address: "192.168.1.10", family: 4 }],
    });

    await assert.rejects(
      extractor.extract("https://example.com/decreto"),
      /bloqueado por segurança/,
    );
    assert.equal(fetched, false);
  });

  it("validates redirect targets before fetching them", async () => {
    let fetchedRequests = 0;
    const extractor = new UrlMaterialExtractor({
      fetch: async () => {
        fetchedRequests += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/private" },
        });
      },
      resolveHost: async () => publicAddress,
    });

    await assert.rejects(
      extractor.extract("https://example.com/redirect"),
      /bloqueado por segurança/,
    );
    assert.equal(fetchedRequests, 1);
  });
});

function createPdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let content = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(content));
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const crossReferenceOffset = Buffer.byteLength(content);
  content += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) {
    content += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  content += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${crossReferenceOffset}\n%%EOF\n`;
  return Buffer.from(content);
}
