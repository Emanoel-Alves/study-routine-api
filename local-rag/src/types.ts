export interface SearchSource {
  title: string;
  url: string;
  text: string;
}

export interface StudyDocument extends SearchSource {
  materialId: string;
}

export interface RagChunk extends StudyDocument {
  userId: string;
  topicId: string;
  chunkIndex: number;
  vector: number[];
}

export type RetrievedChunk = Omit<RagChunk, "vector">;

export interface VectorSearch {
  pruneTopic(
    userId: string,
    topicId: string,
    materialIds: string[],
  ): Promise<void>;
  search(
    vector: number[],
    userId: string,
    topicId: string,
    materialIds: string[],
    limit: number,
  ): Promise<RetrievedChunk[]>;
  replaceMaterialChunks(
    userId: string,
    topicId: string,
    materialId: string,
    chunks: RagChunk[],
  ): Promise<void>;
}

export interface TokenUsage {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TokenGenerationProgress {
  estimatedPromptTokens: number;
  estimatedOutputTokens: number;
  estimatedTotalTokens: number;
}

export interface ChatResult {
  content: string;
  model: string;
}

export interface ChatStreamResult extends ChatResult {
  usage: TokenUsage;
}

export type OllamaFormat = "json" | Record<string, unknown>;

export interface OllamaClient {
  embedMany(texts: string[]): Promise<number[][]>;
  chat(
    messages: { role: "system" | "user"; content: string }[],
    format?: "json",
  ): Promise<ChatResult>;
  chatStream(
    messages: { role: "system" | "user"; content: string }[],
    format: OllamaFormat,
    onProgress?: (generatedCharacters: number) => void,
  ): Promise<ChatStreamResult>;
}

export interface SearchProvider {
  search(query: string): Promise<SearchSource[]>;
}
