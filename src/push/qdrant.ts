import { ProviderHttpError, requestJson, type FetchLike } from "./http.js";
import type { PushPoint, PushPointPayload } from "./point.js";

export interface QdrantCollectionInfo {
  dimension: number;
  distance: string;
}

export interface QdrantClientOptions {
  url: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  retryBaseMs?: number;
}

export class QdrantError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "QdrantError";
  }
}

export interface QdrantPointInput {
  id: string;
  vector: number[];
  payload: PushPointPayload;
}

const RETRIEVE_BATCH = 256;
const UPSERT_BATCH = 64;
const DELETE_BATCH = 256;
const SCROLL_PAGE = 256;

export function isValidCollectionName(name: string): boolean {
  return name.length >= 1 && name.length <= 255 && /^[A-Za-z0-9_-]+$/.test(name);
}

function chunk<T>(values: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    batches.push(values.slice(index, index + size));
  }
  return batches;
}

function validPointId(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) {
    return value.toLowerCase();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

export class QdrantClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly fetchImpl?: FetchLike;
  private readonly sleepImpl?: (ms: number) => Promise<void>;
  private readonly timeoutMs?: number;
  private readonly retryBaseMs?: number;

  constructor(options: QdrantClientOptions) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.apiKey = options.apiKey?.trim() || undefined;
    this.fetchImpl = options.fetchImpl;
    this.sleepImpl = options.sleepImpl;
    this.timeoutMs = options.timeoutMs;
    this.retryBaseMs = options.retryBaseMs;
  }

  private async call(
    path: string,
    options: {
      method?: "GET" | "POST" | "PUT" | "DELETE";
      body?: unknown;
      allow404?: boolean;
    } = {},
  ): Promise<unknown | null> {
    try {
      return await requestJson({
        provider: "Qdrant",
        url: `${this.baseUrl}${path}`,
        method: options.method ?? "POST",
        headers:
          this.apiKey === undefined ? {} : { "api-key": this.apiKey },
        ...(options.body === undefined ? {} : { body: options.body }),
        ...(this.fetchImpl === undefined
          ? {}
          : { fetchImpl: this.fetchImpl }),
        ...(this.sleepImpl === undefined
          ? {}
          : { sleepImpl: this.sleepImpl }),
        ...(this.timeoutMs === undefined
          ? {}
          : { timeoutMs: this.timeoutMs }),
        ...(this.retryBaseMs === undefined
          ? {}
          : { retryBaseMs: this.retryBaseMs }),
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        if (options.allow404 && error.status === 404) return null;
        throw new QdrantError(error.message, error.status);
      }
      throw new QdrantError("Qdrant request failed: network error.");
    }
  }

  async collectionInfo(name: string): Promise<QdrantCollectionInfo | null> {
    const response = (await this.call(
      `/collections/${encodeURIComponent(name)}`,
      { method: "GET", allow404: true },
    )) as {
      result?: {
        config?: {
          params?: {
            vectors?: unknown;
          };
        };
      };
    } | null;
    if (response === null) return null;

    const vectors = response?.result?.config?.params?.vectors;
    if (!vectors || typeof vectors !== "object") {
      throw new QdrantError("Qdrant returned an invalid collection description.");
    }
    const candidate = vectors as { size?: unknown; distance?: unknown };
    if (typeof candidate.size !== "number") {
      throw new QdrantError(
        "The Qdrant collection uses named vectors; push supports exactly one " +
          "unnamed vector per point.",
      );
    }
    if (
      !Number.isSafeInteger(candidate.size) ||
      candidate.size < 1 ||
      candidate.size > 65_536
    ) {
      throw new QdrantError("Qdrant returned an invalid collection vector size.");
    }
    return {
      dimension: candidate.size,
      distance:
        typeof candidate.distance === "string" ? candidate.distance : "Cosine",
    };
  }

  async createCollection(
    name: string,
    size: number,
    distance = "Cosine",
  ): Promise<void> {
    if (!Number.isSafeInteger(size) || size < 1) {
      throw new QdrantError("Cannot create a collection with an invalid vector size.");
    }
    await this.call(`/collections/${encodeURIComponent(name)}?wait=true`, {
      method: "PUT",
      body: { vectors: { size, distance } },
    });
  }

  async deleteCollection(name: string): Promise<void> {
    await this.call(`/collections/${encodeURIComponent(name)}?wait=true`, {
      method: "DELETE",
      allow404: true,
    });
  }

  /**
   * Retrieves payloads for the given point ids. Batches of at most 256 are
   * sent by this method, so callers may pass every point id at once.
   */
  async retrievePoints(
    name: string,
    ids: readonly string[],
  ): Promise<Map<string, Record<string, unknown> | null>> {
    const result = new Map<string, Record<string, unknown> | null>();
    for (const batch of chunk(ids, RETRIEVE_BATCH)) {
      const response = (await this.call(
        `/collections/${encodeURIComponent(name)}/points`,
        {
          method: "POST",
          body: {
            ids: batch,
            with_payload: true,
            with_vector: false,
          },
        },
      )) as { result?: unknown } | null;
      if (!Array.isArray(response?.result)) {
        throw new QdrantError("Qdrant returned an invalid points response.");
      }
      for (const item of response.result as Array<{
        id?: unknown;
        payload?: unknown;
      }>) {
        const id = validPointId(item?.id);
        if (id === null) continue;
        const payload =
          item.payload && typeof item.payload === "object"
            ? (item.payload as Record<string, unknown>)
            : null;
        result.set(id, payload);
      }
    }
    return result;
  }

  /** Upserts points in batches of at most 64. */
  async upsertPoints(name: string, points: readonly QdrantPointInput[]): Promise<void> {
    for (const batch of chunk(points, UPSERT_BATCH)) {
      await this.call(`/collections/${encodeURIComponent(name)}/points?wait=true`, {
        method: "PUT",
        body: {
          points: batch.map((point) => ({
            id: point.id,
            vector: point.vector,
            payload: point.payload,
          })),
        },
      });
    }
  }

  async scrollPoints(
    name: string,
    options: { filter?: Record<string, unknown>; limit?: number } = {},
  ): Promise<Array<{ id: string; payload: Record<string, unknown> | null }>> {
    const pageSize =
      options.limit !== undefined &&
      Number.isSafeInteger(options.limit) &&
      options.limit > 0
        ? options.limit
        : SCROLL_PAGE;
    const points: Array<{ id: string; payload: Record<string, unknown> | null }> = [];
    let offset: unknown = null;
    for (;;) {
      const response = (await this.call(
        `/collections/${encodeURIComponent(name)}/points/scroll`,
        {
          method: "POST",
          body: {
            ...(options.filter === undefined ? {} : { filter: options.filter }),
            limit: pageSize,
            ...(offset === null ? {} : { offset }),
            with_payload: true,
            with_vector: false,
          },
        },
      )) as { result?: { points?: unknown; next_page_offset?: unknown } } | null;
      if (!response || !Array.isArray(response.result?.points)) {
        throw new QdrantError("Qdrant returned an invalid scroll response.");
      }
      for (const item of response.result.points as Array<{ id?: unknown; payload?: unknown }>) {
        const id = validPointId(item?.id);
        if (id === null) continue;
        const payload =
          item.payload && typeof item.payload === "object"
            ? (item.payload as Record<string, unknown>)
            : null;
        points.push({ id, payload });
      }
      const next = response.result.next_page_offset;
      if (next === null || next === undefined) break;
      if (String(next) === String(offset)) {
        throw new QdrantError("Qdrant returned a repeating scroll offset.");
      }
      offset = next;
    }
    return points;
  }

  async deletePoints(name: string, ids: readonly string[]): Promise<void> {
    for (const batch of chunk(ids, DELETE_BATCH)) {
      await this.call(
        `/collections/${encodeURIComponent(name)}/points/delete?wait=true`,
        { method: "POST", body: { points: batch } },
      );
    }
  }

  async pointCount(name: string): Promise<number | null> {
    const response = (await this.call(
      `/collections/${encodeURIComponent(name)}`,
      { method: "GET", allow404: true },
    )) as { result?: { points_count?: unknown } } | null;
    if (response === null) return null;
    return typeof response?.result?.points_count === "number"
      ? response.result.points_count
      : null;
  }
}

export function toQdrantPoint(point: PushPoint, vector: number[]): QdrantPointInput {
  return {
    id: point.id,
    vector,
    payload: point.payload,
  };
}
