import { createReadStream, createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  open,
  readFile,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { decode, encode } from "@toon-format/toon";
import { compress as zstdCompress, init as initZstd } from "@bokuweb/zstd-wasm";
import Database from "better-sqlite3";
import type { Api } from "teleproto";
import {
  jsonlLine,
  markdownBlock,
  markdownHeader,
  topicLabel,
  toonFields,
  toonHeader,
  toonNormalized,
  toonRow,
} from "./render.js";
import { formatIsoDate } from "./format.js";
import { isMediaEnabled, type MediaInfo } from "./media.js";
import {
  PresetEngine,
  buildPresetHeader,
  type PresetHeaderOptions,
  type PresetItem,
  type PresetMediaReference,
  type PresetRecordView,
} from "./presets.js";
import type { RedactionProvenance } from "./redaction.js";
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import { PluginFormatter } from "./plugin-formatter.js";
import type { LoadedFormatterPlugin } from "./plugins.js";
import type { TokenCounter } from "./tokenizer.js";

export { PluginFormatter } from "./plugin-formatter.js";
import type {
  ExportFormat,
  ExportSettings,
  OutputRecord,
  ThreadInfo,
} from "./types.js";

// Internal formatter registry for the four built-in formats. Third-party
// formatters use the public plugin API in src/public/formatter.ts and are
// selected through ExportSettings.plugin instead of this registry.
export interface IncrementalBase {
  /** Finished output that this run extends. */
  readonly outputPath: string;
  readonly messageCount: number;
  readonly bytes: number;
  readonly tokens: number;
  readonly firstDate?: string;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
}

export interface FormatterContext {
  readonly settings: ExportSettings;
  readonly outputPath: string;
  readonly counter: TokenCounter;
  readonly exportId?: string;
  /**
   * Appends to an existing partial output instead of creating it. The
   * single-file JSONL and SQLite formatters support this; other formatters
   * must create their output from scratch.
   */
  readonly resume?: boolean;
  /** Totals already present in a resumed output, used for export_meta. */
  readonly baseTokens?: number;
  readonly baseMessageCount?: number;
  /**
   * Provenance of the profile that supplied defaults for this run. It is
   * written only to metadata stores (SQLite export_meta, chunk manifest), never
   * to data rows.
   */
  readonly profile?: { readonly name: string; readonly hash: string };
  /**
   * Redaction provenance for metadata stores only. It is never written to a
   * data row and never contains raw values.
   */
  readonly redaction?: RedactionProvenance;
  /**
   * Media provenance for metadata stores only. Data rows carry their own
   * media_* columns. Absent when media downloading is off.
   */
  readonly media?: MediaInfo;
  /** Live media totals for export_meta/manifest written during the run. */
  readonly mediaStats?: () => { files: number; bytes: number };
  /**
   * Extends a finished output in place. JSONL appends to the final file,
   * Markdown and TOON stage new records and merge at finalize, and SQLite
   * writes into the final database.
   */
  readonly incremental?: IncrementalBase;
}

export interface FormatterMessage {
  readonly message: Api.Message;
  readonly record: OutputRecord;
  readonly thread?: ThreadInfo;
}

export interface Formatter {
  readonly name: string;
  readonly bytes: number;
  readonly tokens: number;
  readonly chunks?: number;
  init(context: FormatterContext): Promise<void>;
  onBatch(messages: FormatterMessage[]): Promise<void>;
  checkpoint?(): Promise<void>;
  finalize(): Promise<void>;
  abort(): Promise<void>;
}

export type FormatterFactory = (context: FormatterContext) => Formatter;

const formatters = new Map<ExportFormat, FormatterFactory>();

export function registerFormatter(
  key: ExportFormat,
  factory: FormatterFactory,
): void {
  formatters.set(key, factory);
}

export function createFormatter(
  settings: ExportSettings,
  outputPath: string,
  counter: TokenCounter,
  plugin?: LoadedFormatterPlugin,
): Formatter {
  // A formatter plugin owns the output. It is checked before presets and the
  // built-in registry; the CLI rejects combining it with either.
  if (settings.plugin) {
    if (!plugin) {
      throw new Error(
        "The formatter plugin is not loaded. Load it with loadFormatterPlugin() first.",
      );
    }
    return new PluginFormatter(plugin);
  }
  // Presets are always JSONL regardless of settings.format. The CLI forces
  // jsonl, and this branch keeps direct callers honest too.
  if (settings.preset) return new PresetFormatter();
  const factory = formatters.get(settings.format);
  if (!factory) {
    throw new Error(`No formatter registered for format: ${settings.format}`);
  }
  return factory({ settings, outputPath, counter });
}

let zstdReady: Promise<void> | undefined;

async function ensureZstd(): Promise<void> {
  if (!zstdReady) zstdReady = initZstd();
  await zstdReady;
}

async function compressFile(rawPath: string, targetPath: string): Promise<void> {
  await ensureZstd();
  const raw = await readFile(rawPath);
  const compressed = zstdCompress(raw, 10);
  await writeFile(targetPath, compressed, { mode: 0o600 });
  await unlink(rawPath);
}

abstract class TextFormatter implements Formatter {
  abstract readonly name: string;
  protected settings!: ExportSettings;
  protected outputPath!: string;
  protected counter!: TokenCounter;
  protected rawPath!: string;
  protected handle: FileHandle | undefined;
  protected bytesWritten = 0;
  protected tokensWritten = 0;
  protected incremental = false;
  protected incrementalBase: IncrementalBase | undefined;
  protected exportId: string | undefined;

  private canResume(context: FormatterContext): boolean {
    return (
      context.resume === true &&
      context.settings.format === "jsonl" &&
      context.settings.compression === "none"
    );
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async init(context: FormatterContext): Promise<void> {
    this.settings = context.settings;
    this.outputPath = context.outputPath;
    this.counter = context.counter;
    this.exportId = context.exportId;
    this.incremental = context.incremental !== undefined;
    this.incrementalBase = context.incremental;

    if (this.incremental && this.incrementalBase) {
      if (this.settings.format === "jsonl") {
        // JSONL has no header, so appending directly to the finished file is
        // enough. The next plan uses the file as the source of truth if the
        // process dies mid-run.
        this.rawPath = this.incrementalBase.outputPath;
        this.handle = await open(this.rawPath, "a", 0o600);
      } else {
        // Markdown stages new blocks only. The document header and the old
        // records are merged at finalize so a cancel leaves the final file
        // untouched.
        this.rawPath = context.outputPath;
        this.handle = await open(this.rawPath, "wx", 0o600);
      }
      return;
    }

    this.rawPath =
      context.settings.compression === "zstd"
        ? `${context.outputPath}.raw`
        : context.outputPath;
    if (this.canResume(context)) {
      // JSONL has no header, so appending after the retained last record is
      // enough to continue exactly where the killed export stopped.
      this.handle = await open(this.rawPath, "a", 0o600);
      return;
    }
    this.handle = await open(this.rawPath, "wx", 0o600);
    await this.writeHeader();
  }

  protected async write(text: string): Promise<void> {
    if (!this.handle) throw new Error("Writer is not open.");
    await this.handle.write(text);
    this.bytesWritten += Buffer.byteLength(text);
    this.tokensWritten += this.counter.count(text);
  }

  private async closeHandle(): Promise<void> {
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = undefined;
    await handle.close();
  }

  async onBatch(messages: FormatterMessage[]): Promise<void> {
    for (const { message, record, thread } of messages) {
      await this.appendMessage(message, record, thread);
    }
  }

  async checkpoint(): Promise<void> {
    if (this.handle) await this.handle.sync();
  }

  protected abstract writeHeader(): Promise<void>;
  protected abstract appendMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void>;

  async finalize(): Promise<void> {
    if (this.incremental) {
      await this.closeHandle();
      if (this.settings.format === "markdown") {
        await this.mergeIncrementalMarkdown();
      }
      return;
    }
    await this.closeHandle();
    if (this.settings.compression === "zstd") {
      await compressFile(this.rawPath, this.outputPath);
    }
  }

  async abort(): Promise<void> {
    await this.closeHandle();
    if (this.incremental) {
      // Keep the staging file. The next incremental run refetches it.
      return;
    }
    if (this.settings.compression === "zstd") {
      try {
        await compressFile(this.rawPath, this.outputPath);
      } catch {
        // Keep the raw file when compression cannot be completed.
      }
    }
  }

  private async mergeIncrementalMarkdown(): Promise<void> {
    const base = this.incrementalBase;
    if (!base) throw new Error("The incremental base is not available.");
    const staging = this.outputPath;

    if (this.bytesWritten === 0) {
      await unlink(staging).catch(() => undefined);
      return;
    }

    const finalPath = base.outputPath;
    const temporary = `${finalPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const output = createWriteStream(temporary, {
        flags: "wx",
        mode: 0o600,
      });
      // Preserve the original document byte for byte, then add an
      // unambiguous run separator before the new blocks.
      await pipeline(createReadStream(finalPath), output, { end: false });
      const separator =
        `\n---\n\n## Incremental run · ${new Date().toISOString()} · ` +
        `${this.exportId ?? "unknown"}\n\n`;
      await new Promise<void>((resolve, reject) => {
        output.write(separator, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      await pipeline(createReadStream(staging), output);

      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, finalPath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await unlink(staging).catch(() => undefined);
  }
}

class JsonlFormatter extends TextFormatter {
  readonly name = "jsonl";

  protected async writeHeader(): Promise<void> {
    // JSONL has no header: every line is a self-contained record.
  }

  protected async appendMessage(
    _message: Api.Message,
    record: OutputRecord,
    _thread?: ThreadInfo,
  ): Promise<void> {
    await this.write(jsonlLine(record));
  }
}

function presetMedia(
  record: OutputRecord,
): PresetMediaReference | undefined {
  const type = record.media_type;
  const path = record.media_path;
  if (typeof type !== "string" || typeof path !== "string") return undefined;
  return {
    type,
    path,
    ...(typeof record.media_size === "number"
      ? { size: record.media_size }
      : {}),
    ...(typeof record.media_mime === "string"
      ? { mime: record.media_mime }
      : {}),
    ...(typeof record.media_sha256 === "string"
      ? { sha256: record.media_sha256 }
      : {}),
  };
}

function presetView(
  message: Api.Message,
  record: OutputRecord,
  thread?: ThreadInfo,
): PresetRecordView {
  const replyToId =
    thread?.replyToId ??
    (typeof record.reply_to_id === "number" ? record.reply_to_id : undefined);
  const threadRootId =
    thread?.threadRootId ??
    (typeof record.thread_root_id === "number"
      ? record.thread_root_id
      : undefined);
  const media = presetMedia(record);
  return {
    id: typeof record.id === "number" ? record.id : message.id,
    date:
      typeof record.date === "string"
        ? record.date
        : formatIsoDate(message.date),
    ...(typeof record.sender_id === "string"
      ? { sender: record.sender_id }
      : {}),
    ...(typeof record.sender_name === "string"
      ? { senderName: record.sender_name }
      : {}),
    text:
      typeof record.text === "string" ? record.text : message.message ?? "",
    ...(replyToId !== null && replyToId !== undefined ? { replyToId } : {}),
    ...(threadRootId !== null && threadRootId !== undefined
      ? { threadRootId }
      : {}),
    ...(media !== undefined ? { media } : {}),
  };
}

/**
 * Writes a preset dataset: one JSONL header line in init, then one line per
 * extracted item. It reuses the normal single-file partial and zstd handling
 * from TextFormatter. Chunking and resume are rejected before it is created.
 */
class PresetFormatter extends TextFormatter {
  readonly name = "preset";
  private engine: PresetEngine | undefined;
  private header: string | undefined;
  private flushed = false;

  async init(context: FormatterContext): Promise<void> {
    if (context.resume || context.incremental) {
      throw new Error(
        "Preset exports are single-file and do not support resume or incremental mode.",
      );
    }
    const preset = context.settings.preset;
    if (!preset) throw new Error("Preset settings are missing.");
    this.engine = new PresetEngine(preset.name, preset.rules);
    this.header = `${JSON.stringify(
      buildPresetHeader({
        preset,
        source: {
          chat_id: context.settings.group.id,
          chat_title: context.settings.group.title,
          topic_id: context.settings.topicId,
        },
        options: this.headerOptions(context),
      }),
    )}\n`;
    await super.init(context);
  }

  private headerOptions(context: FormatterContext): PresetHeaderOptions {
    const settings = context.settings;
    return {
      format: "jsonl",
      compression: settings.compression,
      fields: [...settings.fields],
      threading: "nested",
      chunking: false,
      range: {
        since: settings.since ?? null,
        until: settings.until ?? null,
        limit: settings.limit ?? null,
      },
      redaction: context.redaction
        ? {
            mode: context.redaction.mode,
            ids: context.redaction.ids,
            map_hash: context.redaction.mapHash,
          }
        : null,
      media: context.media
        ? {
            mode: context.media.mode,
            dir: context.media.dir,
            types: [...context.media.types],
            max_bytes: context.media.maxBytes,
          }
        : null,
    };
  }

  protected async writeHeader(): Promise<void> {
    if (this.header === undefined) {
      throw new Error("The preset header is not prepared.");
    }
    await this.write(this.header);
  }

  private async writeItems(items: readonly PresetItem[]): Promise<void> {
    for (const item of items) {
      await this.write(`${JSON.stringify(item)}\n`);
    }
  }

  protected async appendMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
    if (!this.engine) throw new Error("Preset engine is not open.");
    await this.writeItems(this.engine.push(presetView(message, record, thread)));
  }

  async finalize(): Promise<void> {
    if (!this.flushed) {
      this.flushed = true;
      if (this.engine) await this.writeItems(this.engine.flush());
    }
    await super.finalize();
  }

  async abort(): Promise<void> {
    try {
      if (!this.flushed) {
        this.flushed = true;
        if (this.engine) await this.writeItems(this.engine.flush());
      }
    } catch {
      // Keep whatever was written; the normal abort path still runs.
    }
    await super.abort();
  }
}

class MarkdownFormatter extends TextFormatter {
  readonly name = "markdown";

  protected async writeHeader(): Promise<void> {
    await this.write(markdownHeader(this.settings, this.settings.chunkIndex));
  }

  protected async appendMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
    await this.write(
      markdownBlock(
        message,
        this.settings.fields,
        thread,
        this.settings.threading,
        record,
      ),
    );
  }
}

class ToonFormatter implements Formatter {
  readonly name = "toon";
  private rowsHandle: FileHandle | undefined;
  private rowsPath!: string;
  private rawPath!: string;
  private outputPath!: string;
  private settings!: ExportSettings;
  private counter!: TokenCounter;
  private batch: OutputRecord[] = [];
  private count = 0;
  private bytesWritten = 0;
  private tokensWritten = 0;
  private assembled = false;
  private incremental = false;
  private incrementalBase: IncrementalBase | undefined;
  private exportId: string | undefined;
  private mediaEnabled = false;

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async init(context: FormatterContext): Promise<void> {
    this.settings = context.settings;
    this.outputPath = context.outputPath;
    this.counter = context.counter;
    this.exportId = context.exportId;
    this.incremental = context.incremental !== undefined;
    this.incrementalBase = context.incremental;
    this.mediaEnabled = isMediaEnabled(context.settings.media);
    if (this.incremental) {
      // Stage rows without meta or a messages header. The finished document is
      // assembled only at finalize.
      this.rowsPath = context.outputPath;
      this.rowsHandle = await open(this.rowsPath, "wx", 0o600);
      return;
    }
    this.rowsPath = `${context.outputPath}.rows`;
    this.rawPath = `${context.outputPath}.raw`;
    this.rowsHandle = await open(this.rowsPath, "wx", 0o600);
  }

  async onBatch(messages: FormatterMessage[]): Promise<void> {
    for (const { message, record } of messages) {
      await this.appendMessage(message, record);
    }
  }

  async checkpoint(): Promise<void> {
    await this.flushBatch();
    if (this.rowsHandle) await this.rowsHandle.sync();
  }

  private async appendMessage(
    message: Api.Message,
    record: OutputRecord,
  ): Promise<void> {
    const normalized = toonNormalized(
      { ...record, text: record.text ?? message.message },
      this.settings.fields,
      this.settings.threading,
      this.mediaEnabled,
    );
    const row = toonRow(
      normalized,
      this.settings.fields,
      this.settings.threading,
      this.mediaEnabled,
    );

    this.batch.push(normalized);
    this.count += 1;
    this.bytesWritten += Buffer.byteLength(row);
    this.tokensWritten += this.counter.count(row);

    if (this.batch.length >= 500) await this.flushBatch();
  }

  private async flushBatch(): Promise<void> {
    if (!this.rowsHandle || this.batch.length === 0) return;
    const encoded = encode({ rows: this.batch });
    const lines = encoded.split("\n");
    if (lines.length > 1) {
      await this.rowsHandle.write(`${lines.slice(1).join("\n")}\n`);
    }
    this.batch = [];
  }

  private async closeRows(): Promise<void> {
    if (!this.rowsHandle) return;
    const handle = this.rowsHandle;
    this.rowsHandle = undefined;
    await handle.close();
  }

  private async assemble(): Promise<void> {
    if (this.assembled) return;
    this.assembled = true;

    await this.flushBatch();
    await this.closeRows();

    const header = toonHeader(
      this.settings,
      this.count,
      this.settings.chunkIndex,
    );
    this.bytesWritten += Buffer.byteLength(header);
    this.tokensWritten += this.counter.count(header);

    await writeFile(this.rawPath, header, { mode: 0o600 });

    if (this.count > 0) {
      await pipeline(
        createReadStream(this.rowsPath),
        createWriteStream(this.rawPath, { flags: "a", mode: 0o600 }),
      );
    }
    await unlink(this.rowsPath).catch(() => undefined);

    if (this.settings.compression === "zstd") {
      await compressFile(this.rawPath, this.outputPath);
    } else {
      await rename(this.rawPath, this.outputPath);
    }
  }

  async finalize(): Promise<void> {
    if (this.incremental) {
      await this.flushBatch();
      await this.closeRows();
      if (this.count === 0) {
        await unlink(this.rowsPath).catch(() => undefined);
        return;
      }
      await this.mergeIncremental();
      return;
    }
    await this.assemble();
  }

  async abort(): Promise<void> {
    if (this.incremental) {
      try {
        await this.flushBatch();
        await this.closeRows();
      } catch {
        // Keep the staging rows for the next attempt.
      }
      return;
    }
    try {
      await this.assemble();
    } catch {
      // Keep whatever was assembled on disk.
    }
  }

  private async mergeIncremental(): Promise<void> {
    const base = this.incrementalBase;
    if (!base) throw new Error("The incremental base is not available.");

    const content = await readFile(base.outputPath, "utf8");
    const lines = content.split("\n");
    const headerIndex = lines.findIndex((line) =>
      /^messages(?:\[|:)/.test(line),
    );
    if (headerIndex < 0) {
      throw new Error(
        "The TOON output has no messages header and cannot be extended.",
      );
    }

    const expectedFields = toonFields(
      this.settings.fields,
      this.settings.threading,
      this.mediaEnabled,
    );
    const headerLine = lines[headerIndex];
    if (!/^messages:\s*\[\]\s*$/.test(headerLine)) {
      const match = /^messages\[\d+\]\{([^}]*)\}:\s*$/.exec(headerLine);
      const existingFields = match ? match[1].split(",").filter(Boolean) : [];
      if (
        existingFields.length !== expectedFields.length ||
        existingFields.some(
          (field, index) => field !== expectedFields[index],
        )
      ) {
        throw new Error(
          "The TOON messages header does not match the selected fields and " +
            "threading.",
        );
      }
    }

    let meta: Record<string, unknown>;
    try {
      const decoded = decode(lines.slice(0, headerIndex).join("\n")) as {
        meta?: unknown;
      };
      if (!decoded?.meta || typeof decoded.meta !== "object") {
        throw new Error("missing meta");
      }
      meta = { ...(decoded.meta as Record<string, unknown>) };
    } catch (error) {
      throw new Error(
        `The TOON output has no readable meta block: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const oldRows = lines.slice(headerIndex + 1).join("\n");
    const oldRowCount = oldRows
      .split("\n")
      .filter((line) => line.length > 0).length;
    const totalCount = oldRowCount + this.count;
    meta.message_count = totalCount;
    meta.updated_at = new Date().toISOString();
    meta.last_run_id = this.exportId ?? "unknown";

    const stagedRows = await readFile(this.rowsPath, "utf8");
    const rowSeparator =
      oldRows.length > 0 && !oldRows.endsWith("\n") ? "\n" : "";
    const header = `messages[${totalCount}]{${expectedFields.join(",")}}:`;
    const merged =
      `${encode({ meta })}\n${header}\n` +
      `${oldRows}${rowSeparator}${stagedRows}`;

    const temporary = `${base.outputPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, merged, { mode: 0o600 });
      const handle = await open(temporary, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, base.outputPath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await unlink(this.rowsPath).catch(() => undefined);
  }
}

interface SqliteMediaRow {
  messageId: number;
  type: string;
  path: string;
  size: number;
  mime: string | null;
  sha256: string | null;
}

interface SqliteRow {
  id: number | null;
  date: string | null;
  sender_id: string | null;
  sender_name: string | null;
  reply_to_id: number | null;
  reply_to_exported: number | null;
  thread_root_id: number | null;
  edited_at: string | null;
  text: string;
  media: SqliteMediaRow | null;
}

class SqliteFormatter implements Formatter {
  readonly name = "sqlite";
  private db: Database.Database | undefined;
  private insertMessage: Database.Statement | undefined;
  private insertFts: Database.Statement | undefined;
  private insertMeta: Database.Statement | undefined;
  private insertMedia: Database.Statement | undefined;
  private transaction: ((rows: SqliteRow[]) => void) | undefined;
  private batch: SqliteRow[] = [];
  private count = 0;
  private bytesWritten = 0;
  private tokensWritten = 0;
  private settings!: ExportSettings;
  private counter!: TokenCounter;
  private exportId: string | undefined;
  private profile: { readonly name: string; readonly hash: string } | undefined;
  private redaction: RedactionProvenance | undefined;
  private media: MediaInfo | undefined;
  private mediaStats: (() => { files: number; bytes: number }) | undefined;
  private baseTokens = 0;
  private baseMessageCount = 0;
  private resumed = false;
  private incremental = false;
  private headerWritten = false;

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Formatter interface; this method is synchronous
  async init(context: FormatterContext): Promise<void> {
    this.settings = context.settings;
    this.counter = context.counter;
    this.exportId = context.exportId;
    this.profile = context.profile;
    this.redaction = context.redaction;
    this.media = context.media;
    this.mediaStats = context.mediaStats;
    this.resumed = context.resume === true;
    this.incremental = context.incremental !== undefined;
    this.baseTokens =
      context.incremental?.tokens ?? context.baseTokens ?? 0;
    this.baseMessageCount =
      context.incremental?.messageCount ?? context.baseMessageCount ?? 0;

    const dbPath = this.incremental
      ? context.incremental!.outputPath
      : context.outputPath;
    const db =
      this.incremental || this.resumed
        ? new Database(dbPath, { fileMustExist: true })
        : new Database(dbPath);
    this.db = db;
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = NORMAL");
    const existingVersion = db.pragma("user_version", { simple: true }) as number;
    if (existingVersion > OUTPUT_SCHEMA_VERSION) {
      db.close();
      this.db = undefined;
      throw new Error(
        `SQLite output schema version ${existingVersion} is newer than supported ` +
          `version ${OUTPUT_SCHEMA_VERSION}: ${dbPath}`,
      );
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS export_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER,
        date TEXT,
        sender_id TEXT,
        sender_name TEXT,
        reply_to_id INTEGER,
        reply_to_exported INTEGER,
        thread_root_id INTEGER,
        edited_at TEXT,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_reply_to_id_idx ON messages(reply_to_id);
      CREATE INDEX IF NOT EXISTS messages_thread_root_id_idx ON messages(thread_root_id);
      CREATE UNIQUE INDEX IF NOT EXISTS messages_id_unique_idx ON messages(id);
      CREATE VIEW IF NOT EXISTS threads AS
      SELECT
        m.thread_root_id AS root_id,
        COUNT(*) AS message_count,
        MIN(m.date) AS started_at,
        EXISTS (
          SELECT 1 FROM messages r WHERE r.id = m.thread_root_id
        ) AS root_exported
      FROM messages m
      WHERE m.thread_root_id IS NOT NULL
      GROUP BY m.thread_root_id;
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, sender_name);
    `);
    // The media table exists only for media-enabled exports. Non-media
    // databases keep their exact historical schema.
    if (this.media) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media (
          message_id INTEGER PRIMARY KEY,
          type TEXT NOT NULL,
          path TEXT NOT NULL,
          size INTEGER NOT NULL,
          mime TEXT,
          sha256 TEXT
        );
      `);
    }
    // An incremental run never changes the schema version of an existing
    // output. A normal run creates a fresh database and stamps it as today.
    if (existingVersion === 0 && !this.incremental) {
      db.pragma(`user_version = ${OUTPUT_SCHEMA_VERSION}`);
    }

    this.insertMessage = db.prepare(`
      INSERT OR IGNORE INTO messages (
        id, date, sender_id, sender_name, reply_to_id, reply_to_exported,
        thread_root_id, edited_at, text
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.insertFts = db.prepare(`
      INSERT INTO messages_fts (rowid, text, sender_name) VALUES (?, ?, ?)
    `);
    this.insertMeta = db.prepare(
      "INSERT OR REPLACE INTO export_meta (key, value) VALUES (?, ?)",
    );
    this.insertMedia = this.media
      ? db.prepare(`
          INSERT OR REPLACE INTO media (
            message_id, type, path, size, mime, sha256
          ) VALUES (?, ?, ?, ?, ?, ?)
        `)
      : undefined;

    const insertMessage = this.insertMessage;
    const insertFts = this.insertFts;
    const insertMedia = this.insertMedia;
    this.transaction = db.transaction((rows: SqliteRow[]) => {
      for (const row of rows) {
        const info = insertMessage.run(
          row.id,
          row.date,
          row.sender_id,
          row.sender_name,
          row.reply_to_id,
          row.reply_to_exported,
          row.thread_root_id,
          row.edited_at,
          row.text,
        );
        // The unique index on messages(id) is the last line of defence against
        // duplicates. Do not create an FTS row for an ignored insert.
        if (info.changes > 0) {
          insertFts.run(info.lastInsertRowid, row.text, row.sender_name);
        }
        if (insertMedia && row.media) {
          insertMedia.run(
            row.media.messageId,
            row.media.type,
            row.media.path,
            row.media.size,
            row.media.mime,
            row.media.sha256,
          );
        }
      }
    });

    // An incremental run updates export_meta lazily, only after the first new
    // row is written. A no-op run must not touch the database at all.
    if (!this.incremental) this.writeHeader();
  }

  private writeHeader(): void {
    if (!this.db || !this.insertMeta) throw new Error("SQLite writer is not open.");
    let exportedAt = new Date().toISOString();
    if (this.resumed || this.incremental) {
      // A resumed or extended database keeps the timestamp of the original
      // export run.
      const existing = this.db
        .prepare("SELECT value FROM export_meta WHERE key = 'exported_at'")
        .get() as { value: string } | undefined;
      if (typeof existing?.value === "string" && existing.value) {
        exportedAt = existing.value;
      }
    }
    const meta: Record<string, string> = {
      group: this.settings.group.title,
      group_id: this.settings.group.id,
      scope: topicLabel(this.settings),
      topic_id: this.settings.topicId === null ? "" : String(this.settings.topicId),
      exported_at: exportedAt,
      schema_version: String(OUTPUT_SCHEMA_VERSION),
      format_version: "1",
      fields: JSON.stringify(this.settings.fields),
      threading: this.settings.threading,
      token_profile: this.settings.chunking.tokenProfile,
      tokenizer: this.counter.tokenizer,
      token_estimation: this.counter.accuracy,
      safety_margin: String(this.settings.chunking.safetyMargin),
    };
    if (this.exportId) meta.export_id = this.exportId;
    // Media metadata exists only for media-enabled exports, so a text-only
    // SQLite output keeps its exact historical export_meta.
    if (this.media) {
      meta.media_mode = this.media.mode;
      meta.media_dir = this.media.dir;
      meta.media_types = this.media.types.join(",");
      meta.media_max_bytes = String(this.media.maxBytes);
    }
    // Provenance is set only when this run used a profile. A run without one
    // leaves existing keys untouched instead of deleting them.
    if (this.profile) {
      meta.profile_name = this.profile.name;
      meta.profile_hash = this.profile.hash;
    }
    // Conditional: a non-redacted export keeps the exact golden metadata.
    if (
      this.redaction &&
      (this.redaction.mode !== "none" || this.redaction.ids !== "none")
    ) {
      meta.redaction_mode = this.redaction.mode;
      meta.redact_ids = this.redaction.ids;
      if (this.redaction.mapHash !== null) {
        meta.redactions_hash = this.redaction.mapHash;
      }
    }
    const write = this.db.transaction(() => {
      for (const [key, value] of Object.entries(meta)) this.insertMeta!.run(key, value);
    });
    write();
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Formatter interface; this method is synchronous
  async onBatch(messages: FormatterMessage[]): Promise<void> {
    for (const { message, record, thread } of messages) {
      this.appendMessage(message, record, thread);
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Formatter interface; this method is synchronous
  async checkpoint(): Promise<void> {
    this.flush();
    if (this.incremental && this.count === 0) return;
    this.writeTotals();
  }

  private mediaRow(
    message: Api.Message,
    record: OutputRecord,
  ): SqliteMediaRow | null {
    if (!this.media) return null;
    const type = record.media_type;
    const path = record.media_path;
    const size = record.media_size;
    if (typeof type !== "string" || typeof path !== "string") return null;
    if (typeof size !== "number" || !Number.isFinite(size)) return null;
    return {
      messageId: message.id,
      type,
      path,
      size,
      mime: typeof record.media_mime === "string" ? record.media_mime : null,
      sha256:
        typeof record.media_sha256 === "string" ? record.media_sha256 : null,
    };
  }

  private appendMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): void {
    const row: SqliteRow = {
      id: typeof record.id === "number" ? record.id : null,
      date: typeof record.date === "string" ? record.date : null,
      sender_id: typeof record.sender_id === "string" ? record.sender_id : null,
      sender_name: typeof record.sender_name === "string" ? record.sender_name : null,
      reply_to_id: thread
        ? thread.replyToId
        : typeof record.reply_to_id === "number"
          ? record.reply_to_id
          : null,
      reply_to_exported: thread
        ? thread.replyToExported === null
          ? null
          : thread.replyToExported
            ? 1
            : 0
        : null,
      thread_root_id: thread?.threadRootId ?? null,
      edited_at: typeof record.edited_at === "string" ? record.edited_at : null,
      text: typeof record.text === "string" ? record.text : message.message,
      media: this.mediaRow(message, record),
    };
    this.batch.push(row);
    this.count += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(row));
    this.tokensWritten += this.counter.count(row.text);
    if (this.batch.length >= 250) this.flush();
  }

  private flush(): void {
    if (!this.transaction || this.batch.length === 0) return;
    if (this.incremental && !this.headerWritten) {
      this.writeHeader();
      this.headerWritten = true;
    }
    const rows = this.batch;
    this.batch = [];
    this.transaction(rows);
  }

  private writeTotals(): void {
    if (!this.db || !this.insertMeta) return;
    if (this.incremental && this.count === 0) return;
    const write = this.db.transaction(() => {
      // export_meta covers the whole database, including rows retained from a
      // resumed or extended output, so the plan totals must be added to this
      // run's deltas.
      this.insertMeta!.run("total_tokens", String(this.baseTokens + this.tokensWritten));
      this.insertMeta!.run("message_count", String(this.baseMessageCount + this.count));
      if (this.media && this.mediaStats) {
        const stats = this.mediaStats();
        this.insertMeta!.run("media_files", String(stats.files));
        this.insertMeta!.run("media_bytes", String(stats.bytes));
      }
      if (this.incremental) {
        this.insertMeta!.run("updated_at", new Date().toISOString());
      }
    });
    write();
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Formatter interface; this method is synchronous
  async finalize(): Promise<void> {
    this.flush();
    this.writeTotals();
    if (this.db) {
      if (!this.incremental) this.db.pragma("optimize");
      this.db.close();
      this.db = undefined;
    }
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Formatter interface; this method is synchronous
  async abort(): Promise<void> {
    try {
      this.flush();
      this.writeTotals();
    } finally {
      if (this.db) {
        this.db.close();
        this.db = undefined;
      }
    }
  }
}

registerFormatter("jsonl", () => new JsonlFormatter());
registerFormatter("markdown", () => new MarkdownFormatter());
registerFormatter("toon", () => new ToonFormatter());
registerFormatter("sqlite", () => new SqliteFormatter());
