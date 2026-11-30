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
import type { TokenCounter } from "./tokenizer.js";
import type { ExportSettings, ThreadInfo } from "./types.js";

export type OutputRecord = Record<
  string,
  string | number | boolean | null | undefined
>;

export interface ExportWriter {
  readonly bytes: number;
  readonly tokens: number;
  readonly chunks?: number;
  open(): Promise<void>;
  writeHeader(): Promise<void>;
  writeMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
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

abstract class TextWriter implements ExportWriter {
  protected handle: FileHandle | undefined;
  protected readonly rawPath: string;
  protected bytesWritten = 0;
  protected tokensWritten = 0;

  constructor(
    protected readonly settings: ExportSettings,
    protected readonly partialPath: string,
    protected readonly counter: TokenCounter,
  ) {
    this.rawPath =
      settings.compression === "zstd" ? `${partialPath}.raw` : partialPath;
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async open(): Promise<void> {
    this.handle = await open(this.rawPath, "wx", 0o600);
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

  abstract writeHeader(): Promise<void>;
  abstract writeMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void>;

  async finish(): Promise<void> {
    await this.closeHandle();
    if (this.settings.compression === "zstd") {
      await compressFile(this.rawPath, this.partialPath);
    }
  }

  async abort(): Promise<void> {
    await this.closeHandle();
    if (this.settings.compression === "zstd") {
      try {
        await compressFile(this.rawPath, this.partialPath);
      } catch {
        // Keep the raw file when compression cannot be completed.
      }
    }
  }
}

class JsonlWriter extends TextWriter {
  async writeHeader(): Promise<void> {
    // JSONL has no header: every line is a self-contained record.
  }

  async writeMessage(
    _message: Api.Message,
    record: OutputRecord,
    _thread?: ThreadInfo,
  ): Promise<void> {
    await this.write(jsonlLine(record));
  }
}

class MarkdownWriter extends TextWriter {
  async writeHeader(): Promise<void> {
    await this.write(markdownHeader(this.settings, this.settings.chunkIndex));
  }

  async writeMessage(
    message: Api.Message,
    _record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
    await this.write(
      markdownBlock(message, this.settings.fields, thread, this.settings.threading),
    );
  }
}

class ToonWriter implements ExportWriter {
  private rowsHandle: FileHandle | undefined;
  private readonly rowsPath: string;
  private readonly rawPath: string;
  private readonly fieldNames: string[];
  private batch: OutputRecord[] = [];
  private count = 0;
  private bytesWritten = 0;
  private tokensWritten = 0;
  private assembled = false;

  constructor(
    private readonly settings: ExportSettings,
    private readonly partialPath: string,
    private readonly counter: TokenCounter,
  ) {
    this.rowsPath = `${partialPath}.rows`;
    this.rawPath = `${partialPath}.raw`;
    this.fieldNames = toonFields(settings.fields, settings.threading);
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async open(): Promise<void> {
    this.rowsHandle = await open(this.rowsPath, "wx", 0o600);
  }

  async writeHeader(): Promise<void> {
    // The TOON header needs the final row count, so it is written at assembly time.
  }

  async writeMessage(
    message: Api.Message,
    record: OutputRecord,
    _thread?: ThreadInfo,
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
      await compressFile(this.rawPath, this.partialPath);
    } else {
      await rename(this.rawPath, this.partialPath);
    }
  }

  async finish(): Promise<void> {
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

class SqliteWriter implements ExportWriter {
  private db: Database.Database | undefined;
  private insertMessage: Database.Statement | undefined;
  private insertFts: Database.Statement | undefined;
  private insertMeta: Database.Statement | undefined;
  private transaction: ((rows: SqliteRow[]) => void) | undefined;
  private batch: SqliteRow[] = [];
  private count = 0;
  private bytesWritten = 0;
  private tokensWritten = 0;

  constructor(
    private readonly settings: ExportSettings,
    private readonly partialPath: string,
    private readonly counter: TokenCounter,
  ) {}

  get bytes(): number {
    return this.bytesWritten;
  }

  get tokens(): number {
    return this.tokensWritten;
  }

  async open(): Promise<void> {
    const db = new Database(this.partialPath);
    this.db = db;
    db.pragma("journal_mode = DELETE");
    db.pragma("synchronous = NORMAL");
    db.exec(`
      CREATE TABLE export_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE messages (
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
      CREATE INDEX messages_reply_to_id_idx ON messages(reply_to_id);
      CREATE INDEX messages_thread_root_id_idx ON messages(thread_root_id);
      CREATE VIEW threads AS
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
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, sender_name);
    `);

    this.insertMessage = db.prepare(`
      INSERT INTO messages (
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
        insertFts.run(info.lastInsertRowid, row.text, row.sender_name);
      }
    });
  }

  async writeHeader(): Promise<void> {
    if (!this.db || !this.insertMeta) throw new Error("SQLite writer is not open.");
    const meta: Record<string, string> = {
      group: this.settings.group.title,
      group_id: this.settings.group.id,
      scope: topicLabel(this.settings),
      topic_id: this.settings.topicId === null ? "" : String(this.settings.topicId),
      exported_at: new Date().toISOString(),
      format_version: "1",
      fields: JSON.stringify(this.settings.fields),
      threading: this.settings.threading,
      token_profile: this.settings.chunking.tokenProfile,
      tokenizer: this.counter.tokenizer,
      token_estimation: this.counter.accuracy,
      safety_margin: String(this.settings.chunking.safetyMargin),
    };
    const write = this.db.transaction(() => {
      for (const [key, value] of Object.entries(meta)) this.insertMeta!.run(key, value);
    });
    write();
  }

  async writeMessage(
    message: Api.Message,
    record: OutputRecord,
    thread?: ThreadInfo,
  ): Promise<void> {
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
      this.insertMeta!.run("total_tokens", String(this.tokensWritten));
      this.insertMeta!.run("message_count", String(this.count));
    });
    write();
  }

  async finish(): Promise<void> {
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

export function createWriter(
  settings: ExportSettings,
  partialPath: string,
  counter: TokenCounter,
): ExportWriter {
  switch (settings.format) {
    case "jsonl":
      return new JsonlWriter(settings, partialPath, counter);
    case "markdown":
      return new MarkdownWriter(settings, partialPath, counter);
    case "toon":
      return new ToonWriter(settings, partialPath, counter);
    case "sqlite":
      return new SqliteWriter(settings, partialPath, counter);
  }
}
