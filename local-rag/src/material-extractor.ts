import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { extractFromHtml } from "@extractus/article-extractor";
import { convert } from "html-to-text";
import { PDFParse } from "pdf-parse";

const maxDownloadBytes = 20 * 1024 * 1024;
const maxDocumentLength = 20_000;
const maxPdfPages = 20;
const maxRedirects = 5;
const requestTimeoutMs = 20_000;

const blockedIpv4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedIpv4.addSubnet(network, prefix, "ipv4");
}

const blockedIpv6 = new BlockList();
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  blockedIpv6.addSubnet(network, prefix, "ipv6");
}

type ResolvedAddress = { address: string; family: number };
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface MaterialTextExtractor {
  extract(url: string): Promise<string>;
}

export class MaterialExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaterialExtractionError";
  }
}

export class UrlMaterialExtractor implements MaterialTextExtractor {
  private readonly fetcher: Fetcher;
  private readonly resolveHost: HostResolver;

  constructor(
    dependencies: {
      fetch?: Fetcher;
      resolveHost?: HostResolver;
    } = {},
  ) {
    this.fetcher = dependencies.fetch ?? ((url, init) => fetch(url, init));
    this.resolveHost =
      dependencies.resolveHost ??
      (async (hostname) => lookup(hostname, { all: true, verbatim: true }));
  }

  async extract(rawUrl: string): Promise<string> {
    let url = parseUrl(rawUrl);
    let response: Response | undefined;

    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      await this.assertPublicUrl(url);
      try {
        response = await this.fetcher(url.toString(), {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(requestTimeoutMs),
          headers: {
            accept: "text/html, application/pdf, text/plain;q=0.9, */*;q=0.1",
            "user-agent": "StudyRoutineLocalRag/1.0",
          },
        });
      } catch (error) {
        if (
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError")
        ) {
          throw new MaterialExtractionError(
            "O tempo limite para baixar o material foi excedido.",
          );
        }
        throw new MaterialExtractionError(
          "Não foi possível acessar o link do material.",
        );
      }

      if (!isRedirect(response.status)) break;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects === maxRedirects) {
        throw new MaterialExtractionError(
          "O link redirecionou além do limite permitido.",
        );
      }

      const nextUrl = new URL(location, url);
      if (url.protocol === "https:" && nextUrl.protocol !== "https:") {
        throw new MaterialExtractionError(
          "O redirecionamento para HTTP não é permitido.",
        );
      }
      url = nextUrl;
    }

    if (!response?.ok) {
      throw new MaterialExtractionError(
        `O link respondeu com HTTP ${response?.status ?? "inválido"}.`,
      );
    }

    const bytes = await readBody(response, maxDownloadBytes);
    const contentType = (response.headers.get("content-type") ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    const isPdf =
      contentType === "application/pdf" ||
      bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"));

    if (isPdf) return extractPdfText(bytes);
    if (
      contentType === "text/html" ||
      contentType === "application/xhtml+xml"
    ) {
      return extractHtmlText(bytes.toString("utf8"), url.toString());
    }
    if (contentType?.startsWith("text/")) {
      return requireText(bytes.toString("utf8"));
    }

    throw new MaterialExtractionError(
      "Formato não suportado. O link precisa apontar para uma página HTML, texto ou PDF.",
    );
  }

  private async assertPublicUrl(url: URL): Promise<void> {
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.port.length > 0
    ) {
      throw new MaterialExtractionError(
        "Somente links HTTP(S) públicos nas portas padrão podem ser indexados.",
      );
    }

    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".home.arpa")
    ) {
      throw new MaterialExtractionError(
        "O link aponta para um endereço local e foi bloqueado por segurança.",
      );
    }

    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await this.resolveHost(hostname);
    if (
      addresses.length === 0 ||
      addresses.some(({ address, family }) => !isPublicAddress(address, family))
    ) {
      throw new MaterialExtractionError(
        "O link aponta para um endereço local ou não público e foi bloqueado por segurança.",
      );
    }
  }
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new MaterialExtractionError(
      "O link do material não é uma URL válida.",
    );
  }
}

function isPublicAddress(address: string, family: number): boolean {
  const parsedFamily = isIP(address);
  if (parsedFamily === 4 && family === 4) {
    return !blockedIpv4.check(address, "ipv4");
  }
  if (parsedFamily === 6 && family === 6) {
    return !blockedIpv6.check(address, "ipv6");
  }
  return false;
}

function isRedirect(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new MaterialExtractionError(
      "O material excede o limite de 20 MB para indexação.",
    );
  }

  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new MaterialExtractionError(
          "O material excede o limite de 20 MB para indexação.",
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes);
}

async function extractHtmlText(html: string, url: string): Promise<string> {
  try {
    const article = await extractFromHtml(html, url, {
      contentLengthThreshold: 80,
    });
    const content = article?.content || html;
    return requireText(convert(content, { wordwrap: false }));
  } catch (error) {
    if (error instanceof MaterialExtractionError) throw error;
    throw new MaterialExtractionError(
      "Não foi possível extrair texto da página.",
    );
  }
}

async function extractPdfText(bytes: Buffer): Promise<string> {
  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText({ first: 1, last: maxPdfPages });
    return requireText(result.text);
  } catch {
    throw new MaterialExtractionError(
      "Não foi possível ler o conteúdo textual do PDF.",
    );
  } finally {
    await parser.destroy();
  }
}

function requireText(text: string): string {
  const normalized = text.trim().slice(0, maxDocumentLength);
  if (!normalized) {
    throw new MaterialExtractionError(
      "Nenhum texto utilizável foi encontrado no material.",
    );
  }
  return normalized;
}
