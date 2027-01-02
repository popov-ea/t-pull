import {
  EmbeddingError,
  embedItems,
  type Embedder,
} from "./embeddings.js";
import { readPushSource, type PushSource } from "./input.js";
import { buildPoint, type PushPoint } from "./point.js";
import {
  QdrantClient,
  isValidCollectionName,
  toQdrantPoint,
} from "./qdrant.js";

export interface PushEngineOptions {
  inputPath: string;
  collection: string;
  chatId?: string;
  chatTitle?: string;
  limit?: number;
  batchSize: number;
  recreate: boolean;
  /** Delete stale points in the same chat scope that are not in this export. */
  sync?: boolean;
  qdrant: QdrantClient;
  embedder: Embedder;
  /**
   * Known vector size before any embedding (OpenAI dimensions or a BYO
   * embeddings file). A collection with another size fails as a config error.
   */
  expectedDimension?: number;
  onProgress?: (event: PushProgress) => void;
  now?: () => Date;
}

export interface PushProgress {
  phase: "read" | "compare" | "embed" | "upsert" | "delete";
  scanned: number;
  messages: number;
  embedded: number;
  skipped: number;
  upserted: number;
  deleted: number;
}

export type PushStatus = "complete" | "unchanged" | "nothing-to-push";

export interface PushSummary {
  status: PushStatus;
  collection: string;
  scanned: number;
  messages: number;
  embedded: number;
  skipped: number;
  upserted: number;
  deleted: number;
  dimension: number | null;
  provider: string;
  model: string | null;
}

/** Invalid configuration discovered before or while planning the push. */
export class PushCollectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushCollectionError";
  }
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    batches.push(values.slice(index, index + size));
  }
  return batches;
}

function checkedVector(value: unknown, provider: string, index: number): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new EmbeddingError(
      `${provider} returned an invalid vector for item ${index + 1}.`,
    );
  }
  const vector: number[] = [];
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw new EmbeddingError(
        `${provider} returned an invalid vector for item ${index + 1}.`,
      );
    }
    vector.push(entry);
  }
  return vector;
}

function payloadContentHash(
  payload: Record<string, unknown> | null,
): string | null {
  if (!payload) return null;
  return typeof payload.content_hash === "string" ? payload.content_hash : null;
}

function scopeFilter(source: PushSource): Record<string, unknown> {
  return {
    must: [
      { key: "chat_id", match: { value: source.chatId } },
      source.topicId === null
        ? { is_null: { key: "topic_id" } }
        : { key: "topic_id", match: { value: source.topicId } },
    ],
  };
}

export async function runPushEngine(
  options: PushEngineOptions,
): Promise<PushSummary> {
  if (!isValidCollectionName(options.collection)) {
    throw new PushCollectionError(
      "Invalid collection name. Use 1-255 letters, digits, hyphens or underscores.",
    );
  }
  if (
    !Number.isSafeInteger(options.batchSize) ||
    options.batchSize < 1 ||
    options.batchSize > 256
  ) {
    throw new PushCollectionError("--batch-size must be between 1 and 256.");
  }
  if (options.sync && options.limit !== undefined) {
    throw new PushCollectionError(
      "--sync cannot be combined with --limit: a limited push would delete other messages in the chat scope.",
    );
  }
  if (options.sync && options.recreate) {
    throw new PushCollectionError(
      "--sync cannot be combined with --recreate: --recreate already rebuilds the collection.",
    );
  }

  const source: PushSource = await readPushSource(options.inputPath, {
    ...(options.chatId === undefined ? {} : { chatId: options.chatId }),
    ...(options.chatTitle === undefined ? {} : { chatTitle: options.chatTitle }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
  });

  const provider = options.embedder.name;
  const model = options.embedder.model ?? null;
  const summaryBase = {
    collection: options.collection,
    scanned: source.scanned,
    messages: source.messages.length,
    provider,
    model,
  } as const;

  let embedded = 0;
  let upserted = 0;
  let deleted = 0;
  let skipped = source.skipped;
  const report = (phase: PushProgress["phase"]): void => {
    options.onProgress?.({
      phase,
      scanned: source.scanned,
      messages: source.messages.length,
      embedded,
      skipped,
      upserted,
      deleted,
    });
  };

  report("read");
  if (source.messages.length === 0) {
    let emptyDeleted = 0;
    let emptyDimension = options.expectedDimension ?? null;
    if (options.sync) {
      const emptyInfo = await options.qdrant.collectionInfo(options.collection);
      if (emptyInfo) {
        emptyDimension = emptyInfo.dimension;
        const scoped = await options.qdrant.scrollPoints(options.collection, {
          filter: scopeFilter(source),
        });
        const staleIds = scoped.map((point) => point.id);
        if (staleIds.length > 0) {
          await options.qdrant.deletePoints(options.collection, staleIds);
          emptyDeleted = staleIds.length;
        }
        deleted = emptyDeleted;
        report("delete");
      }
    }
    return {
      ...summaryBase,
      status: emptyDeleted > 0 ? "complete" : "nothing-to-push",
      embedded: 0,
      skipped,
      upserted: 0,
      deleted: emptyDeleted,
      dimension: emptyDimension,
    };
  }

  const exportedAt =
    source.exportedAt ?? (options.now?.() ?? new Date()).toISOString();
  const points: PushPoint[] = source.messages.map((message) =>
    buildPoint(source, message, exportedAt),
  );

  const seen = new Set<number>();
  for (const point of points) {
    if (seen.has(point.messageId)) {
      throw new PushCollectionError(
        `Duplicate message id ${point.messageId} in the input. ` +
          `Point ids must be unique per chat.`,
      );
    }
    seen.add(point.messageId);
  }

  let dimension = options.expectedDimension ?? null;

  if (options.recreate) {
    await options.qdrant.deleteCollection(options.collection);
  }

  let info = await options.qdrant.collectionInfo(options.collection);
  if (info) {
    if (dimension !== null && info.dimension !== dimension) {
      throw new PushCollectionError(
        `Collection ${options.collection} has vector size ${info.dimension}, ` +
          `but this run expects ${dimension}. Use --recreate to replace it.`,
      );
    }
    dimension = info.dimension;
  }
  const collectionDimension = info?.dimension ?? null;

  let existing = new Map<string, Record<string, unknown> | null>();
  if (info) {
    existing = await options.qdrant.retrievePoints(
      options.collection,
      points.map((point) => point.id),
    );
  }

  const changed: PushPoint[] = [];
  for (const point of points) {
    const payload = existing.get(point.id.toLowerCase());
    if (payload === undefined || payload === null) {
      changed.push(point);
      continue;
    }
    if (payloadContentHash(payload) !== point.contentHash) {
      changed.push(point);
    }
  }
  skipped = source.skipped + (points.length - changed.length);
  report("compare");

  let collectionReady = info !== null;

  for (const batch of chunks(changed, options.batchSize)) {
    const vectors = await embedItems(
      options.embedder,
      batch.map((point) => ({ id: point.messageId, text: point.text })),
    );
    if (vectors.length !== batch.length) {
      throw new EmbeddingError(
        `${provider} returned ${vectors.length} vectors for ${batch.length} inputs.`,
      );
    }

    const checked = vectors.map((vector, index) =>
      checkedVector(vector, provider, index),
    );
    const batchDimension = checked[0]?.length;
    if (batchDimension === undefined || batchDimension < 1) {
      throw new EmbeddingError(`${provider} returned an empty vector.`);
    }
    for (let index = 0; index < checked.length; index += 1) {
      if (checked[index].length !== batchDimension) {
        throw new EmbeddingError(
          `${provider} returned vectors with different dimensions.`,
        );
      }
    }
    if (dimension !== null && batchDimension !== dimension) {
      if (collectionDimension !== null) {
        throw new PushCollectionError(
          `Collection ${options.collection} has vector size ${collectionDimension}, ` +
            `but the embedding provider returned ${batchDimension}. ` +
            `Use --recreate with the right embedding model or collection.`,
        );
      }
      throw new EmbeddingError(
        `${provider} returned vectors with dimension ${batchDimension}, ` +
          `but this run expects ${dimension}.`,
      );
    }
    dimension = batchDimension;
    embedded += batch.length;
    report("embed");

    if (!collectionReady) {
      await options.qdrant.createCollection(
        options.collection,
        dimension,
      );
      collectionReady = true;
    }

    await options.qdrant.upsertPoints(
      options.collection,
      batch.map((point, index) =>
        toQdrantPoint(point, checked[index]),
      ),
    );
    upserted += batch.length;
    report("upsert");
  }

  if (options.sync && info) {
    const currentIds = new Set(points.map((point) => point.id.toLowerCase()));
    const scoped = await options.qdrant.scrollPoints(options.collection, {
      filter: scopeFilter(source),
    });
    const staleIds = scoped
      .filter((point) => !currentIds.has(point.id.toLowerCase()))
      .map((point) => point.id);
    if (staleIds.length > 0) {
      await options.qdrant.deletePoints(options.collection, staleIds);
      deleted = staleIds.length;
    }
    report("delete");
  }

  return {
    ...summaryBase,
    status: changed.length === 0 && deleted === 0 ? "unchanged" : "complete",
    embedded,
    skipped,
    upserted,
    deleted,
    dimension: dimension ?? null,
  };
}
