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
import { formatIsoDate, senderDisplayName } from "./format.js";
import type { ExportSettings } from "./types.js";

export type OutputRecord = Record<string, string | number | null | undefined>;

export interface ExportWriter {
  readonly bytes: number;
  open(): Promise<void>;
  writeHeader(): Promise<void>;
  writeMessage(message: Api.Message, record: OutputRecord): Promise<void>;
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

function topicLabel(settings: ExportSettings): string {
  if (settings.topicId === null) return "Entire group";
  return settings.topicLabel ?? `Topic #${settings.topicId}`;
}

abstract class TextWriter implements ExportWriter {
  protected handle: FileHandle | undefined;
  protected readonly rawPath: string;
  protected bytesWritten = 0;

  constructor(
    protected readonly settings: ExportSettings,
    protected readonly partialPath: string,
  ) {
    this.rawPath =
      settings.compression === "zstd" ? `${partialPath}.raw` : partialPath;
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  async open(): Promise<void> {
    this.handle = await open(this.rawPath, "wx", 0o600);
  }

  protected async write(text: string): Promise<void> {
    if (!this.handle) throw new Error("Writer is not open.");
    await this.handle.write(text);
    this.bytesWritten += Buffer.byteLength(text);
  }

  private async closeHandle(): Promise<void> {
    if (!this.handle) return;
    const handle = this.handle;
    this.handle = undefined;
    await handle.close();
  }

  abstract writeHeader(): Promise<void>;
  abstract writeMessage(message: Api.Message, record: OutputRecord): Promise<void>;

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

  async writeMessage(_message: Api.Message, record: OutputRecord): Promise<void> {
    await this.write(`${JSON.stringify(record)}\n`);
  }
}

class TranscriptWriter extends TextWriter {
  private previousDate: string | undefined;
  private previousSender: string | undefined;
  private wroteMessage = false;

  async writeHeader(): Promise<void> {
    const lines = [
      `# Group: ${this.settings.group.title}`,
      `# Scope: ${topicLabel(this.settings)}`,
      `# Exported: ${new Date().toISOString()}`,
      "",
    ];
    await this.write(`${lines.join("\n")}\n`);
  }

  async writeMessage(message: Api.Message): Promise<void> {
    const showDate = this.settings.fields.includes("date");
    const showSender = this.settings.fields.includes("sender_name");
    const showReply = this.settings.fields.includes("reply_to_id");
    const iso = formatIsoDate(message.date);
    const date = iso.slice(0, 10);
    const time = iso.slice(11, 16);

    if (showDate && date !== this.previousDate) {
      if (this.wroteMessage) await this.write("\n");
      await this.write(`## ${date}\n`);
      this.previousDate = date;
      this.previousSender = undefined;
    }

    const sender = showSender ? senderDisplayName(message) : undefined;
    const showSenderPrefix = sender !== undefined && sender !== this.previousSender;
    const senderPart = showSenderPrefix ? `${sender}: ` : "";
    const replyPart =
      showReply && message.replyToMsgId !== undefined
        ? `↳#${message.replyToMsgId} `
        : "";
    const timePart = showDate ? `[${time}] ` : "";
    const text = message.message.replace(/\s+$/u, "");

    await this.write(`${timePart}${senderPart}${replyPart}${text}\n`);
    this.previousSender = sender;
    this.wroteMessage = true;
  }
}

class MarkdownWriter extends TextWriter {
  async writeHeader(): Promise<void> {
    const lines = [
      `# ${this.settings.group.title}`,
      "",
      `> ${topicLabel(this.settings)} · exported ${new Date().toISOString()}`,
      "",
    ];
    await this.write(`${lines.join("\n")}\n`);
  }

  async writeMessage(message: Api.Message): Promise<void> {
    const showDate = this.settings.fields.includes("date");
    const showSender = this.settings.fields.includes("sender_name");
    const showReply = this.settings.fields.includes("reply_to_id");
    const iso = formatIsoDate(message.date);
    const stamp = `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

    const headerParts: string[] = [];
    if (showSender) {
      headerParts.push(`**${senderDisplayName(message) ?? "Unknown sender"}**`);
    }
    if (showDate) headerParts.push(stamp);
    const header = headerParts.join(" · ");

    const reply =
      showReply && message.replyToMsgId !== undefined
        ? `> Replying to #${message.replyToMsgId}\n`
        : "";
    const text = message.message.replace(/\s+$/u, "");

    await this.write(`${header ? `${header}\n` : ""}${reply}${text}\n\n`);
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
  private assembled = false;

  constructor(
    private readonly settings: ExportSettings,
    private readonly partialPath: string,
  ) {
    this.rowsPath = `${partialPath}.rows`;
    this.rawPath = `${partialPath}.raw`;
    this.fieldNames = ["text", ...settings.fields];
  }

  get bytes(): number {
    return this.bytesWritten;
  }

  async open(): Promise<void> {
    this.rowsHandle = await open(this.rowsPath, "wx", 0o600);
  }

  async writeHeader(): Promise<void> {
    // The TOON header needs the final row count, so it is written at assembly time.
  }

  async writeMessage(message: Api.Message, record: OutputRecord): Promise<void> {
    const normalized: OutputRecord = { text: record.text ?? message.message };
    for (const field of this.settings.fields) {
      normalized[field] = record[field] ?? null;
    }

    this.batch.push(normalized);
    this.count += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(normalized));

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

    const meta = {
      group: this.settings.group.title,
      scope: topicLabel(this.settings),
      exported_at: new Date().toISOString(),
      format_version: 1,
      message_count: this.count,
    };
    const metaText = encode({ meta });
    const messagesHeader =
      this.count === 0
        ? "messages: []"
        : `messages[${this.count}]{${this.fieldNames.join(",")}}:`;
    await writeFile(this.rawPath, `${metaText}\n${messagesHeader}\n`, {
      mode: 0o600,
    });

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
  edited_at: string | null;
  text: string;
}

class SqliteWriter implements ExportWriter {
  private db: Database.Database | undefined;
  private insertMessage: Database.Statement | undefined;
  private insertFts: Database.Statement | undefined;
  private transaction: ((rows: SqliteRow[]) => void) | undefined;
  private batch: SqliteRow[] = [];
  private count = 0;
  private bytesWritten = 0;

  constructor(
    private readonly settings: ExportSettings,
    private readonly partialPath: string,
  ) {}

  get bytes(): number {
    return this.bytesWritten;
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
        edited_at TEXT,
        text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(text, sender_name);
    `);

    this.insertMessage = db.prepare(`
      INSERT INTO messages (id, date, sender_id, sender_name, reply_to_id, edited_at, text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.insertFts = db.prepare(`
      INSERT INTO messages_fts (rowid, text, sender_name) VALUES (?, ?, ?)
    `);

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
          row.edited_at,
          row.text,
        );
        insertFts.run(info.lastInsertRowid, row.text, row.sender_name);
      }
    });
  }

  async writeHeader(): Promise<void> {
    if (!this.db) throw new Error("SQLite writer is not open.");
    const meta: Record<string, string> = {
      group: this.settings.group.title,
      group_id: this.settings.group.id,
      scope: topicLabel(this.settings),
      topic_id: this.settings.topicId === null ? "" : String(this.settings.topicId),
      exported_at: new Date().toISOString(),
      format_version: "1",
      fields: JSON.stringify(this.settings.fields),
    };
    const insert = this.db.prepare(
      "INSERT OR REPLACE INTO export_meta (key, value) VALUES (?, ?)",
    );
    const write = this.db.transaction(() => {
      for (const [key, value] of Object.entries(meta)) insert.run(key, value);
    });
    write();
  }

  async writeMessage(message: Api.Message, record: OutputRecord): Promise<void> {
    const row: SqliteRow = {
      id: typeof record.id === "number" ? record.id : null,
      date: typeof record.date === "string" ? record.date : null,
      sender_id: typeof record.sender_id === "string" ? record.sender_id : null,
      sender_name: typeof record.sender_name === "string" ? record.sender_name : null,
      reply_to_id: typeof record.reply_to_id === "number" ? record.reply_to_id : null,
      edited_at: typeof record.edited_at === "string" ? record.edited_at : null,
      text: typeof record.text === "string" ? record.text : message.message,
    };
    this.batch.push(row);
    this.count += 1;
    this.bytesWritten += Buffer.byteLength(JSON.stringify(row));
    if (this.batch.length >= 250) this.flush();
  }

  private flush(): void {
    if (!this.transaction || this.batch.length === 0) return;
    const rows = this.batch;
    this.batch = [];
    this.transaction(rows);
  }

  async finish(): Promise<void> {
    this.flush();
    if (this.db) {
      this.db.pragma("optimize");
      this.db.close();
      this.db = undefined;
    }
  }

  async abort(): Promise<void> {
    try {
      this.flush();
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
): ExportWriter {
  switch (settings.format) {
    case "jsonl":
      return new JsonlWriter(settings, partialPath);
    case "transcript":
      return new TranscriptWriter(settings, partialPath);
    case "markdown":
      return new MarkdownWriter(settings, partialPath);
    case "toon":
      return new ToonWriter(settings, partialPath);
    case "sqlite":
      return new SqliteWriter(settings, partialPath);
  }
}
