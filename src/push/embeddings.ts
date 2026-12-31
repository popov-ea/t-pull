import { readFile } from "node:fs/promises";
import { requestJson, type FetchLike } from "./http.js";

export type EmbeddingProvider = "openai" | "ollama" | "none";

export interface EmbedInput {
  id: number;
  text: string;
}

/**
 * Provider-neutral embedding interface. Batching and dimension validation
 * live in the push engine so every provider behaves the same way.
 */
export interface Embedder {
  name: EmbeddingProvider;
  model?: string;
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Optional id-aware path. BYO embeddings (`none`) need the message id
   * because the vector file is keyed by it and equal texts may map to
   * different vectors. Providers without this method use embed().
   */
  embedMessages?(items: EmbedInput[]): Promise<number[][]>;
}

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface ProviderOptions {
  url?: string;
  model?: string;
  dimensions?: number;
  /** Test hooks. Production callers pass no URL. */
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retryBaseMs?: number;
}

function validateVector(
  value: unknown,
  provider: string,
  index: number,
): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new EmbeddingError(
      `${provider} returned an invalid embedding for item ${index + 1}.`,
    );
  }
  const vector: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new EmbeddingError(
        `${provider} returned an invalid embedding for item ${index + 1}.`,
      );
    }
    vector.push(entry);
  }
  return vector;
}

function assertEmbeddingCount(
  provider: string,
  actual: number,
  expected: number,
): void {
  if (actual !== expected) {
    throw new EmbeddingError(
      `${provider} returned ${actual} embeddings for ${expected} inputs.`,
    );
  }
}

export function createOpenAiEmbedder(
  apiKey: string,
  options: ProviderOptions = {},
): Embedder {
  const model = options.model ?? "text-embedding-3-small";
  const url = options.url ?? "https://api.openai.com/v1/embeddings";
  return {
    name: "openai",
    model,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const response = (await requestJson({
        provider: "OpenAI",
        url,
        headers: { authorization: `Bearer ${apiKey}` },
        body: {
          model,
          input: texts,
          ...(options.dimensions === undefined
            ? {}
            : { dimensions: options.dimensions }),
        },
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(options.sleepImpl === undefined
          ? {}
          : { sleepImpl: options.sleepImpl }),
        ...(options.timeoutMs === undefined
          ? {}
          : { timeoutMs: options.timeoutMs }),
        ...(options.retryBaseMs === undefined
          ? {}
          : { retryBaseMs: options.retryBaseMs }),
      })) as { data?: unknown };

      if (!Array.isArray(response?.data)) {
        throw new EmbeddingError("OpenAI returned an invalid embeddings response.");
      }
      const items = response.data as Array<Record<string, unknown>>;
      assertEmbeddingCount("OpenAI", items.length, texts.length);

      // OpenAI documents that data is in input order and also includes an
      // index. Sort only when every item carries a usable index.
      const allIndexed = items.every(
        (item) =>
          typeof item?.index === "number" &&
          Number.isInteger(item.index) &&
          item.index >= 0 &&
          item.index < items.length,
      );
      const ordered = allIndexed
        ? [...items].sort(
            (left, right) =>
              (left.index as number) - (right.index as number),
          )
        : items;

      return ordered.map((item, index) =>
        validateVector(item?.embedding, "OpenAI", index),
      );
    },
  };
}

function resolveOllamaUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicit) return explicit;
  const base = env.OLLAMA_URL?.trim() || "http://localhost:11434";
  return `${base.replace(/\/+$/, "")}/api/embed`;
}

export function createOllamaEmbedder(
  options: ProviderOptions & { apiKey?: string; env?: NodeJS.ProcessEnv } = {},
): Embedder {
  const model = options.model ?? "nomic-embed-text";
  const url = resolveOllamaUrl(options.url, options.env ?? process.env);
  const apiKey = options.apiKey?.trim();
  return {
    name: "ollama",
    model,
    async embed(texts: string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const response = (await requestJson({
        provider: "Ollama",
        url,
        headers:
          apiKey === undefined || apiKey === ""
            ? {}
            : { authorization: `Bearer ${apiKey}` },
        body: { model, input: texts },
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
        ...(options.sleepImpl === undefined
          ? {}
          : { sleepImpl: options.sleepImpl }),
        ...(options.timeoutMs === undefined
          ? {}
          : { timeoutMs: options.timeoutMs }),
        ...(options.retryBaseMs === undefined
          ? {}
          : { retryBaseMs: options.retryBaseMs }),
      })) as { embeddings?: unknown };

      if (!Array.isArray(response?.embeddings)) {
        throw new EmbeddingError("Ollama returned an invalid embeddings response.");
      }
      assertEmbeddingCount(
        "Ollama",
        response.embeddings.length,
        texts.length,
      );
      return response.embeddings.map((value, index) =>
        validateVector(value, "Ollama", index),
      );
    },
  };
}

export interface ByoEmbeddings {
  vectors: Map<number, number[]>;
  /** Null only for an empty file; a file with vectors has a fixed dimension. */
  dimension: number | null;
}

/**
 * Parses a BYO JSONL file. The whole file is configuration, so malformed
 * content fails before any input is read.
 */
export async function loadByoEmbeddings(path: string): Promise<ByoEmbeddings> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new EmbeddingError(`Cannot read the embeddings file: ${path}`);
  }

  const vectors = new Map<number, number[]>();
  let dimension: number | null = null;
  let lineNumber = 0;
  for (const line of raw.split(/\r?\n/)) {
    lineNumber += 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record: unknown;
    try {
      record = JSON.parse(trimmed);
    } catch {
      throw new EmbeddingError(
        `Embeddings file line ${lineNumber} is not valid JSON.`,
      );
    }
    if (!record || typeof record !== "object") {
      throw new EmbeddingError(
        `Embeddings file line ${lineNumber} must be a JSON object.`,
      );
    }
    const candidate = record as {
      message_id?: unknown;
      id?: unknown;
      vector?: unknown;
    };
    const id = candidate.message_id ?? candidate.id;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id <= 0
    ) {
      throw new EmbeddingError(
        `Embeddings file line ${lineNumber} needs a positive integer message_id.`,
      );
    }
    if (vectors.has(id)) {
      throw new EmbeddingError(
        `Embeddings file has more than one vector for message ${id}.`,
      );
    }
    const vector = validateVector(candidate.vector, "Embeddings file", lineNumber - 1);
    if (dimension === null) dimension = vector.length;
    else if (vector.length !== dimension) {
      throw new EmbeddingError(
        `Embeddings file mixes vector dimensions (${dimension} and ${vector.length}).`,
      );
    }
    vectors.set(id, vector);
  }

  if (dimension === null) {
    return { vectors, dimension: null };
  }
  return { vectors, dimension };
}

export function createByoEmbedder(
  embeddings: ByoEmbeddings,
): Embedder {
  return {
    name: "none",
    embed(): Promise<number[][]> {
      return Promise.reject(
        new EmbeddingError(
          "BYO embeddings are keyed by message id; use the id-aware path.",
        ),
      );
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- implements the async provider interface; this method is synchronous
    async embedMessages(items: EmbedInput[]): Promise<number[][]> {
      return items.map((item) => {
        const vector = embeddings.vectors.get(item.id);
        if (!vector) {
          throw new EmbeddingError(
            `The embeddings file has no vector for message ${item.id}.`,
          );
        }
        return vector;
      });
    },
  };
}

export async function embedItems(
  embedder: Embedder,
  items: EmbedInput[],
): Promise<number[][]> {
  if (items.length === 0) return [];
  return embedder.embedMessages
    ? embedder.embedMessages(items)
    : embedder.embed(items.map((item) => item.text));
}
