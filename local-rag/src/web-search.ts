import { isIP } from "node:net";
import { search } from "duck-duck-scrape";
import type { SearchProvider, SearchSource } from "./types.ts";

type SearchFunction = (query: string) => Promise<SearchSource[]>;
type WarningLogger = (message: string, error: unknown) => void;

interface SearchSourceProvider {
  name: string;
  search: SearchFunction;
}

const defaultSearchProviders: SearchSourceProvider[] = [
  { name: "DuckDuckGo", search: searchDuckDuckGo },
  { name: "fontes oficiais brasileiras", search: searchOfficialSources },
  { name: "Crossref", search: searchCrossref },
  { name: "Wikipédia", search: searchWikipedia },
];

const officialBrazilianDomains = [
  "gov.br",
  "planalto.gov.br",
  "camara.leg.br",
  "senado.leg.br",
  "tcu.gov.br",
  "cgu.gov.br",
] as const;

type DuckDuckGoResult = {
  title: string;
  url: string;
  description: string;
};

type DuckDuckGoSearch = (query: string) => Promise<DuckDuckGoResult[]>;

export class WebSearchProvider implements SearchProvider {
  private readonly providers: SearchSourceProvider[];
  private readonly warn: WarningLogger;

  constructor(
    providers: SearchSourceProvider[] = defaultSearchProviders,
    warn: WarningLogger = (message, error) => {
      console.warn(message, error instanceof Error ? error.message : error);
    },
  ) {
    this.providers = providers;
    this.warn = warn;
  }

  async search(query: string): Promise<SearchSource[]> {
    const results = await Promise.all(
      this.providers.map(async (provider) => {
        try {
          return await provider.search(query);
        } catch (error) {
          this.warn(`Busca no ${provider.name} falhou.`, error);
          return null;
        }
      }),
    );
    const availableResults = results.filter(
      (result): result is SearchSource[] => result !== null,
    );
    if (availableResults.length === 0) {
      throw new SearchUnavailableError();
    }

    const sources: SearchSource[] = [];
    const seenUrls = new Set<string>();
    for (let index = 0; sources.length < 3; index += 1) {
      let foundAtIndex = false;
      for (const providerResults of availableResults) {
        const source = providerResults[index];
        if (!source || seenUrls.has(source.url)) continue;
        seenUrls.add(source.url);
        sources.push(source);
        foundAtIndex = true;
        if (sources.length === 3) break;
      }
      if (!foundAtIndex) break;
    }
    return sources;
  }
}

export class SearchUnavailableError extends Error {
  constructor() {
    super(
      "A busca na web está indisponível. Tente novamente mais tarde ou adicione materiais manualmente.",
    );
    this.name = "SearchUnavailableError";
  }
}

async function searchDuckDuckGo(query: string): Promise<SearchSource[]> {
  const results = await searchDuckDuckGoResults(query);
  const sources: SearchSource[] = [];

  for (const item of results) {
    const source = createSource(item.title, item.url, item.description);
    if (!source || sources.some((existing) => existing.url === source.url)) {
      continue;
    }
    sources.push(source);
    if (sources.length === 3) break;
  }

  return sources;
}

export async function searchOfficialSources(
  query: string,
  searchResults: DuckDuckGoSearch = searchDuckDuckGoResults,
): Promise<SearchSource[]> {
  const siteQuery = officialBrazilianDomains
    .map((domain) => `site:${domain}`)
    .join(" OR ");
  const results = await searchResults(`${query} (${siteQuery})`);
  const sources: SearchSource[] = [];

  for (const item of results) {
    if (!isOfficialBrazilianUrl(item.url)) continue;
    const source = createSource(item.title, item.url, item.description);
    if (!source || sources.some((existing) => existing.url === source.url)) {
      continue;
    }
    sources.push(source);
    if (sources.length === 3) break;
  }
  return sources;
}

async function searchDuckDuckGoResults(
  query: string,
): Promise<DuckDuckGoResult[]> {
  const result = await search(query, {
    locale: "br-pt",
    region: "br-pt",
    marketRegion: "br",
  });
  return result.results;
}

async function searchCrossref(query: string): Promise<SearchSource[]> {
  const url = new URL("https://api.crossref.org/works");
  url.search = new URLSearchParams({
    "query.bibliographic": query,
    rows: "5",
  }).toString();
  const response = await fetch(url, {
    headers: {
      "user-agent": "StudyRoutineLocalRAG/0.1 (local study app)",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Crossref respondeu com HTTP ${response.status}.`);
  }

  const result: unknown = await response.json();
  if (
    !isRecord(result) ||
    !isRecord(result.message) ||
    !Array.isArray(result.message.items)
  ) {
    throw new Error("A resposta do Crossref tem um formato inválido.");
  }

  const sources: SearchSource[] = [];
  for (const work of result.message.items) {
    if (!isRecord(work)) continue;
    const title = firstString(work.title);
    const doi = typeof work.DOI === "string" ? work.DOI : "";
    const url =
      typeof work.URL === "string"
        ? work.URL
        : doi
          ? `https://doi.org/${encodeURI(doi)}`
          : "";
    const abstract =
      typeof work.abstract === "string" ? htmlToText(work.abstract) : "";
    const containerTitle = firstString(work["container-title"]);
    const year = publicationYear(work);
    const authors = authorNames(work.author);
    const metadata = [
      containerTitle && `Publicação: ${containerTitle}`,
      year && `Ano: ${year}`,
      authors && `Autores: ${authors}`,
    ]
      .filter(Boolean)
      .join(". ");
    const text = abstract || `Registro acadêmico. ${title}. ${metadata}`;
    const source = createSource(title, url, text);
    if (source) sources.push(source);
    if (sources.length === 3) break;
  }
  return sources;
}

async function searchWikipedia(query: string): Promise<SearchSource[]> {
  const url = new URL("https://pt.wikipedia.org/w/api.php");
  url.search = new URLSearchParams({
    action: "query",
    list: "search",
    srsearch: query,
    format: "json",
    utf8: "1",
    srlimit: "5",
  }).toString();
  const response = await fetch(url, {
    headers: {
      "user-agent": "StudyRoutineLocalRAG/0.1 (local study app)",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Wikipédia respondeu com HTTP ${response.status}.`);
  }

  const result: unknown = await response.json();
  if (
    typeof result !== "object" ||
    result === null ||
    !("query" in result) ||
    typeof result.query !== "object" ||
    result.query === null ||
    !("search" in result.query) ||
    !Array.isArray(result.query.search)
  ) {
    throw new Error("A resposta da Wikipédia tem um formato inválido.");
  }

  const sources: SearchSource[] = [];
  for (const page of result.query.search) {
    if (
      typeof page !== "object" ||
      page === null ||
      !("title" in page) ||
      typeof page.title !== "string" ||
      !("snippet" in page) ||
      typeof page.snippet !== "string"
    ) {
      continue;
    }
    const title = page.title.trim();
    const articlePath = encodeURIComponent(title.replace(/ /g, "_"));
    const source = createSource(
      title,
      `https://pt.wikipedia.org/wiki/${articlePath}`,
      page.snippet,
    );
    if (source) sources.push(source);
    if (sources.length === 3) break;
  }
  return sources;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstString(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const [first] = value;
  return typeof first === "string" ? first.trim() : "";
}

function publicationYear(work: Record<string, unknown>): string {
  const published = work.published;
  if (!isRecord(published) || !Array.isArray(published["date-parts"])) {
    return "";
  }
  const [dateParts] = published["date-parts"];
  if (!Array.isArray(dateParts) || typeof dateParts[0] !== "number") {
    return "";
  }
  return String(dateParts[0]);
}

function authorNames(value: unknown): string {
  if (!Array.isArray(value)) return "";
  const names = value.slice(0, 2).flatMap((author) => {
    if (!isRecord(author)) return [];
    const given = typeof author.given === "string" ? author.given : "";
    const family = typeof author.family === "string" ? author.family : "";
    const name = `${given} ${family}`.trim();
    return name ? [name] : [];
  });
  return `${names.join(", ")}${value.length > 2 ? " et al." : ""}`;
}

function createSource(
  title: string,
  url: string,
  text: string,
): SearchSource | null {
  const safeUrl = publicHttpUrl(url);
  const cleanTitle = htmlToText(title).slice(0, 200);
  const cleanText = htmlToText(text).slice(0, 500);
  if (!safeUrl || !cleanTitle || !cleanText) return null;
  return { title: cleanTitle, url: safeUrl, text: cleanText };
}

function isOfficialBrazilianUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
    return officialBrazilianDomains.some(
      (domain) => hostname === domain || hostname.endsWith(`.${domain}`),
    );
  } catch {
    return false;
  }
}

function htmlToText(value: string): string {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function publicHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username ||
      url.password ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      (isIP(hostname) === 4 && !isPublicIpv4(hostname)) ||
      (isIP(hostname) === 6 && !isPublicIpv6(hostname))
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function isPublicIpv4(address: string): boolean {
  const [first, second, third] = address.split(".").map(Number);
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 0) ||
    (first === 192 && second === 2) ||
    (first === 192 && second === 88 && third === 99) ||
    (first === 192 && second === 168) ||
    (first === 198 && (second === 18 || second === 19)) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  return (
    (normalized.startsWith("2") || normalized.startsWith("3")) &&
    !normalized.startsWith("2001:db8:") &&
    !normalized.startsWith("2001:0:") &&
    !normalized.startsWith("2002:")
  );
}
