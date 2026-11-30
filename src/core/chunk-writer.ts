import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api } from "teleproto";
import {
  chunkFileName,
  chunkHeaderReserve,
  effectiveChunkBudget,
  messageCost,
} from "./chunking.js";
import { formatIsoDate } from "./format.js";
import {
  createFormatter,
  type Formatter,
  type FormatterContext,
  type FormatterMessage,
} from "./formatters.js";
import type { MediaInfo } from "./media.js";
import type { RedactionProvenance } from "./redaction.js";
import { topicLabel } from "./render.js";
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import type { TokenCounter } from "./tokenizer.js";
import type {
  ChunkManifestEntry,
  ExportManifest,
  ExportSettings,
  OutputRecord,
  ThreadInfo,
} from "./types.js";

interface TailItem {
  message: Api.Message;
  record: OutputRecord;
  thread?: ThreadInfo;
  id: number;
  date: string;
  cost: number;
}

interface ChunkState {
  index: number;
  file: string;
  path: string;
  writer: Formatter;
  messages: number;
  newMessages: number;
  tokens: number;
  firstId?: number;
  firstNewId?: number;
  lastId?: number;
  firstDate?: string;
  lastDate?: string;
  overlapIds: number[];
  tail: TailItem[];
  oversized: boolean;
}

const CHUNK_PAD = 3;

export class ChunkedWriter implements Formatter {
  readonly name = "chunked";
  private readonly budget: number;
  private readonly capacity: number;
  private readonly headerReserve: number;
  private readonly overlapLimit: number;
  private readonly chunksList: ChunkManifestEntry[] = [];
  private current: ChunkState | undefined;
  private lastTail: TailItem[] = [];
  private totalTokens = 0;
  private totalBytes = 0;
  private totalNewMessages = 0;
  private totalOverlapMessages = 0;
  private exportId: string | undefined;
  private profile: { readonly name: string; readonly hash: string } | undefined;
  private redaction: RedactionProvenance | undefined;
  private media: MediaInfo | undefined;
  private mediaStats: (() => { files: number; bytes: number }) | undefined;

  constructor(
    private readonly settings: ExportSettings,
    private readonly partialDir: string,
    private readonly counter: TokenCounter,
  ) {
    this.budget = effectiveChunkBudget(settings);
    this.headerReserve = chunkHeaderReserve(settings, counter);
    this.capacity = Math.max(1, this.budget - this.headerReserve);
    this.overlapLimit = Math.max(0, settings.chunking.overlapMessages);
  }

  get bytes(): number {
    return this.totalBytes + (this.current?.writer.bytes ?? 0);
  }

  get tokens(): number {
    return this.totalTokens + (this.current?.writer.tokens ?? 0);
  }

  get chunks(): number {
    return this.chunksList.length;
  }

  async init(context: FormatterContext): Promise<void> {
    // The chunk writer is configured in its constructor; init only creates the
    // output directory and remembers the export identity for the manifest.
    this.exportId = context.exportId;
    this.profile = context.profile;
    this.redaction = context.redaction;
    this.media = context.media;
    this.mediaStats = context.mediaStats;
    await mkdir(this.partialDir);
  }

  async checkpoint(): Promise<void> {
    await this.current?.writer.checkpoint?.();
  }

  async onBatch(messages: FormatterMessage[]): Promise<void> {
    for (const { message, record, thread } of messages) {
      await this.append(message, record, thread);
    }
  }

  private async append(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
    const cost = messageCost(
      this.settings,
      message,
      record,
      this.counter,
      thread,
    );

    if (!this.current) {
      await this.startChunk([], cost);
    } else if (
      this.current.messages > 0 &&
      this.current.tokens + cost > this.capacity
    ) {
      await this.finalizeCurrent();
      await this.startChunk(this.lastTail, cost);
    }

    await this.appendMessage(message, record, cost, thread);
  }

  private async startChunk(overlapItems: TailItem[], nextCost: number): Promise<void> {
    const index = this.chunksList.length + 1;
    const file = chunkFileName(index, this.settings.format, this.settings.compression);
    const path = join(this.partialDir, file);
    const settings = { ...this.settings, chunkIndex: index };
    const context: FormatterContext = {
      settings,
      outputPath: path,
      counter: this.counter,
    };
    const writer = createFormatter(settings, path, this.counter);

    await writer.init(context);

    const state: ChunkState = {
      index,
      file,
      path,
      writer,
      messages: 0,
      newMessages: 0,
      tokens: 0,
      overlapIds: [],
      tail: [],
      oversized: false,
    };
    this.current = state;

    let overlap = overlapItems.slice(-this.overlapLimit);
    if (nextCost > this.capacity) {
      overlap = [];
    }
    while (
      overlap.length > 0 &&
      overlap.reduce((sum, item) => sum + item.cost, 0) + nextCost > this.capacity
    ) {
      overlap.shift();
    }

    for (const item of overlap) {
      await this.appendExisting(item);
    }
  }

  private async appendMessage(
    message: Api.Message,
    record: OutputRecord,
    cost: number,
    thread?: ThreadInfo,
  ): Promise<void> {
    const state = this.current;
    if (!state) throw new Error("Chunk writer is not open.");

    await state.writer.onBatch([{ message, record, thread }]);

    const iso = formatIsoDate(message.date);
    state.messages += 1;
    state.newMessages += 1;
    state.tokens += cost;
    state.firstId ??= message.id;
    state.firstNewId ??= message.id;
    state.lastId = message.id;
    state.firstDate ??= iso;
    state.lastDate = iso;
    if (cost > this.capacity) state.oversized = true;

    state.tail.push({ message, record, thread, id: message.id, date: iso, cost });
    if (state.tail.length > this.overlapLimit) state.tail.shift();

    this.totalNewMessages += 1;
  }

  private async appendExisting(item: TailItem): Promise<void> {
    const state = this.current;
    if (!state) throw new Error("Chunk writer is not open.");

    await state.writer.onBatch([
      { message: item.message, record: item.record, thread: item.thread },
    ]);

    state.messages += 1;
    state.tokens += item.cost;
    state.firstId ??= item.id;
    state.lastId = item.id;
    state.firstDate ??= item.date;
    state.lastDate = item.date;
    state.overlapIds.push(item.id);
    if (item.cost > this.capacity) state.oversized = true;

    state.tail.push(item);
    if (state.tail.length > this.overlapLimit) state.tail.shift();
  }

  private async finalizeCurrent(): Promise<void> {
    const state = this.current;
    if (!state) return;

    await state.writer.finalize();
    const fileStat = await stat(state.path);
    const content = await readFile(state.path);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const topicKey = this.settings.topicId === null ? "all" : `topic-${this.settings.topicId}`;
    const pad = String(state.index).padStart(CHUNK_PAD, "0");

    const entry: ChunkManifestEntry = {
      chunk_id: `${this.settings.group.id}:${topicKey}:${pad}`,
      index: state.index,
      file: state.file,
      bytes: fileStat.size,
      uncompressed_bytes: state.writer.bytes,
      tokens: state.writer.tokens,
      messages: state.messages,
      new_messages: state.newMessages,
      overlap_messages: state.overlapIds.length,
      overlap_message_ids: state.overlapIds,
      first_message_id: state.firstId,
      first_new_message_id: state.firstNewId,
      last_message_id: state.lastId,
      first_date: state.firstDate,
      last_date: state.lastDate,
      oversized: state.oversized,
      over_budget: state.writer.tokens > this.budget,
      sha256,
    };

    this.chunksList.push(entry);
    this.totalTokens += entry.tokens;
    this.totalBytes += entry.bytes;
    this.totalOverlapMessages += entry.overlap_messages;
    this.lastTail = state.tail;
    this.current = undefined;
  }

  private async writeManifest(status: "complete" | "partial"): Promise<void> {
    const mediaStats = this.media ? this.mediaStats?.() : undefined;
    const manifest: ExportManifest = {
      schema_version: OUTPUT_SCHEMA_VERSION,
      export_id: this.exportId,
      ...(this.profile
        ? {
            profile_name: this.profile.name,
            profile_hash: this.profile.hash,
          }
        : {}),
      ...(this.media
        ? {
            media_mode: this.media.mode,
            media_dir: this.media.dir,
            media_files: mediaStats?.files ?? 0,
            media_bytes: mediaStats?.bytes ?? 0,
          }
        : {}),
      ...(this.redaction &&
      (this.redaction.mode !== "none" || this.redaction.ids !== "none")
        ? {
            redaction: {
              mode: this.redaction.mode,
              ids: this.redaction.ids,
              map_hash: this.redaction.mapHash,
            },
          }
        : {}),
      status,
      export: {
        group_id: this.settings.group.id,
        group_title: this.settings.group.title,
        topic_id: this.settings.topicId,
        topic_label: topicLabel(this.settings),
        exported_at: new Date().toISOString(),
        fields: [...this.settings.fields],
      },
      format: this.settings.format,
      compression: this.settings.compression,
      threading: this.settings.threading,
      chunking: {
        enabled: true,
        budget: this.settings.chunking.budget,
        effective_budget: this.budget,
        token_profile: this.settings.chunking.tokenProfile,
        tokenizer: this.counter.tokenizer,
        token_estimation: this.counter.accuracy,
        safety_margin: this.settings.chunking.safetyMargin,
        overlap_messages: this.settings.chunking.overlapMessages,
      },
      totals: {
        messages: this.totalNewMessages,
        tokens: this.totalTokens,
        bytes: this.totalBytes,
        chunks: this.chunksList.length,
        overlap_messages: this.totalOverlapMessages,
      },
      chunks: this.chunksList,
    };

    await writeFile(
      join(this.partialDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  async finalize(): Promise<void> {
    await this.finalizeCurrent();
    await this.writeManifest("complete");
  }

  async abort(): Promise<void> {
    try {
      if (this.current) {
        try {
          await this.finalizeCurrent();
        } catch {
          try {
            await this.current?.writer.abort();
          } catch {
            // Ignore writer cleanup errors.
          }
          this.current = undefined;
        }
      }
      await this.writeManifest("partial");
    } catch {
      // Keep the partial directory as-is.
    }
  }
}
