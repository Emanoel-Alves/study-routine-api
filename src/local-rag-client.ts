export class LocalRagError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "LocalRagError";
    this.statusCode = statusCode;
  }
}

interface LocalRagConfiguration {
  url?: string;
  secret?: string;
}

const localRagStreamTimeoutMs = 660_000;

export class LocalRagClient {
  private readonly configuration: LocalRagConfiguration;
  private readonly fetcher: typeof fetch;

  constructor(
    configuration: LocalRagConfiguration,
    fetcher: typeof fetch = fetch,
  ) {
    this.configuration = configuration;
    this.fetcher = fetcher;
  }

  async request<T>(
    path: string,
    body: unknown,
    timeoutMs = 180_000,
  ): Promise<T> {
    const { url, secret } = this.getRequestTarget(path);

    try {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": secret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message =
          typeof result === "object" &&
          result !== null &&
          "error" in result &&
          typeof result.error === "string"
            ? result.error
            : "O serviço local de IA não conseguiu processar a solicitação.";
        const statusCode =
          response.status === 409 ? 409 : response.status === 503 ? 503 : 502;
        throw new LocalRagError(message, statusCode);
      }
      if (result === null || typeof result !== "object") {
        throw new LocalRagError(
          "O serviço local de IA retornou uma resposta inválida.",
          502,
        );
      }
      return result as T;
    } catch (error) {
      if (error instanceof LocalRagError) throw error;
      throw new LocalRagError(
        error instanceof Error && error.name === "TimeoutError"
          ? "O serviço local de IA demorou demais para responder."
          : "O serviço local de IA está indisponível.",
        503,
      );
    }
  }

  async stream(
    path: string,
    body: unknown,
    onOpen: () => void,
    onEvent: (event: unknown) => void | Promise<void>,
  ): Promise<void> {
    const { url, secret } = this.getRequestTarget(path);

    try {
      const response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": secret,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(localRagStreamTimeoutMs),
      });
      if (!response.ok) {
        const result: unknown = await response.json().catch(() => null);
        const message =
          typeof result === "object" &&
          result !== null &&
          "error" in result &&
          typeof result.error === "string"
            ? result.error
            : "O serviço local de IA não conseguiu processar a solicitação.";
        const statusCode =
          response.status === 409 ? 409 : response.status === 503 ? 503 : 502;
        throw new LocalRagError(message, statusCode);
      }
      if (!response.body) {
        throw new LocalRagError(
          "O serviço local de IA não iniciou a transmissão.",
          502,
        );
      }

      onOpen();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const processLine = async (line: string): Promise<void> => {
        if (!line.trim()) return;
        let event: unknown;
        try {
          event = JSON.parse(line);
        } catch {
          throw new LocalRagError(
            "O serviço local de IA transmitiu um evento inválido.",
            502,
          );
        }
        await onEvent(event);
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) await processLine(line);
        }
        buffer += decoder.decode();
        await processLine(buffer);
      } finally {
        reader.releaseLock();
      }
    } catch (error) {
      if (error instanceof LocalRagError) throw error;
      throw new LocalRagError(
        error instanceof Error && error.name === "TimeoutError"
          ? "O serviço local de IA demorou demais para responder."
          : "O serviço local de IA está indisponível.",
        503,
      );
    }
  }

  private getRequestTarget(path: string): { url: URL; secret: string } {
    const url = this.configuration.url;
    const secret = this.configuration.secret;
    if (!url || !secret || Buffer.byteLength(secret) < 32) {
      throw new LocalRagError(
        "O serviço local de IA não está configurado.",
        503,
      );
    }

    let endpoint: URL;
    try {
      endpoint = new URL(url);
    } catch {
      throw new LocalRagError(
        "A URL do serviço local de IA está inválida.",
        503,
      );
    }
    if (
      endpoint.protocol !== "https:" &&
      !(
        endpoint.protocol === "http:" &&
        ["127.0.0.1", "localhost", "::1"].includes(endpoint.hostname)
      )
    ) {
      throw new LocalRagError("O serviço local de IA precisa usar HTTPS.", 503);
    }
    return { url: new URL(path, endpoint), secret };
  }
}
