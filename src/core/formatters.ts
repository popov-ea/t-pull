import { createReadStream, createWriteStream } from "node:fs";
import {
  open,
  readFile,
  rename,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { encode } from "@toon-format/toon";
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
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import type { TokenCounter } from "./tokenizer.js";
import type {
  ExportFormat,
  ExportSettings,
  OutputRecord,
  ThreadInfo,
} from "./types.js";

// Internal formatter registry. Formats are built in; there is no public plugin API.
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
): Formatter {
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
    await this.closeHandle();
    if (this.settings.compression === "zstd") {
      await compressFile(this.rawPath, this.outputPath);
    }
  }

  async abort(): Promise<void> {
    await this.closeHandle();
    if (this.settings.compression === "zstd") {
      try {
        await compressFile(this.rawPath, this.outputPath);
      } catch {
        // Keep the raw file when compression cannot be completed.
      }
    }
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

class MarkdownFormatter extends TextFormatter {
  readonly name = "markdown";

  protected async writeHeader(): Promise<void> {
    await this.write(markdownHeader(this.settings, this.settings.chunkIndex));
  }

  protected async appendMessage(
    message: Api.Message,
    _record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
    await this.write(
      markdownBlock(message, this.settings.fields, thread, this.settings.threading),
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
    );
    const row = toonRow(
      normalized,
      this.settings.fields,
      this.settings.threading,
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
    await this.assemble();
  }

  async abort(): Promise<void> {
    try {
      await this.assemble();
    } catch {
      // Keep whatever was assembled on disk.
    }
  }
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
}

class SqliteFormatter implements Formatter {
  readonly name = "sqlite";
  private db: Database.Database | undefined;
  private insertMessage: Database.Statement | undefined;
  private insertFts: Database.Statement | undefined;
  private insertMeta: Database.Statement | undefined;
  private transaction: ((rows: SqliteRow[]) => void) | undefined;
  private batch: SqliteRow[] = [];
  private count = 0;
  private bytesWritten = 0;
  private tokensWritten = 0;
  private settings!: ExportSettings;
  private counter!: TokenCounter;
  private exportId: string | undefined;
  private baseTokens = 0;
  private baseMessageCount = 0;
  private resumed = false;

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async init(context: FormatterContext): Promise<void> {
    this.settings = context.settings;
    this.counter = context.counter;
    this.exportId = context.exportId;
    this.resumed = context.resume === true;
    this.baseTokens = context.baseTokens ?? 0;
    this.baseMessageCount = context.baseMessageCount ?? 0;

    const db = this.resumed
      ? new Database(context.outputPath, { fileMustExist: true })
      : new Database(context.outputPath);
    this.db = db;
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = NORMAL");
    const existingVersion = db.pragma("user_version", { simple: true }) as number;
    if (existingVersion > OUTPUT_SCHEMA_VERSION) {
      db.close();
      this.db = undefined;
      throw new Error(
        `SQLite output schema version ${existingVersion} is newer than supported ` +
          `version ${OUTPUT_SCHEMA_VERSION}: ${context.outputPath}`,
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
    if (existingVersion === 0) {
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

    const insertMessage = this.insertMessage;
    const insertFts = this.insertFts;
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
      }
    });

    await this.writeHeader();
  }

  private async writeHeader(): Promise<void> {
    if (!this.db || !this.insertMeta) throw new Error("SQLite writer is not open.");
    let exportedAt = new Date().toISOString();
    if (this.resumed) {
      // A resumed database keeps the timestamp of the original export run.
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
    const write = this.db.transaction(() => {
      for (const [key, value] of Object.entries(meta)) this.insertMeta!.run(key, value);
    });
    write();
  }

  async onBatch(messages: FormatterMessage[]): Promise<void> {
    for (const { message, record, thread } of messages) {
      this.appendMessage(message, record, thread);
    }
  }

  async checkpoint(): Promise<void> {
    this.flush();
    this.writeTotals();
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
    };
    this.batch.push(row);
    this.count += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(row));
    this.tokensWritten += this.counter.count(row.text);
    if (this.batch.length >= 250) this.flush();
  }

  private flush(): void {
    if (!this.transaction || this.batch.length === 0) return;
    const rows = this.batch;
    this.batch = [];
    this.transaction(rows);
  }

  private writeTotals(): void {
    if (!this.db || !this.insertMeta) return;
    const write = this.db.transaction(() => {
      // export_meta covers the whole database, including rows retained from a
      // resumed partial, so the plan totals must be added to this run's deltas.
      this.insertMeta!.run("total_tokens", String(this.baseTokens + this.tokensWritten));
      this.insertMeta!.run("message_count", String(this.baseMessageCount + this.count));
    });
    write();
  }

  async finalize(): Promise<void> {
    this.flush();
    this.writeTotals();
    if (this.db) {
      this.db.pragma("optimize");
      this.db.close();
      this.db = undefined;
    }
  }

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
