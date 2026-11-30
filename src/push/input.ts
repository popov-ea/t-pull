import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { createInterface } from "node:readline";
import Database from "better-sqlite3";

/**
 * A message normalized from an existing export. The push command never talks
 * to Telegram, so this is the only input model.
 */
export interface PushMessage {
  id: number;
  date: string | null;
  text: string;
  senderId?: string;
  senderName?: string;
  replyToId?: number;
  threadRootId?: number;
  editedAt?: string;
  mediaPath?: string;
  mediaType?: string;
}

export interface PushSource {
  chatId: string;
  chatTitle: string | null;
  topicId: number | null;
  sourceFormat: "jsonl" | "sqlite";
  /** Export timestamp from the sidecar or SQLite export_meta, when present. */
  exportedAt: string | null;
  messages: PushMessage[];
  /** Records examined, including ones skipped by the reader. */
  scanned: number;
  /** Records without a usable id or with empty text. */
  skipped: number;
}

export interface ReadPushSourceOptions {
  chatId?: string;
  chatTitle?: string;
  limit?: number;
}

export class PushInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushInputError";
  }
}

const SQLITE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db"]);

function trimOptional(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function normalizedDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  if (typeof value === "string" && value.trim() !== "") return value;
  return null;
}

function optionalPositiveId(value: unknown, field: string): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new PushInputError(`Invalid ${field} in the export.`);
  }
  return value;
}

export function requirePushChatId(
  chatId: string | undefined,
  source: string,
): string {
  const trimmed = trimOptional(chatId);
  if (!trimmed) {
    throw new PushInputError(
      `No chat id found for ${source}. Re-export with a .meta.json sidecar ` +
        `or pass --chat-id.`,
    );
  }
  return trimmed;
}

interface Sidecar {
  chat_id?: unknown;
  chat_title?: unknown;
  topic_id?: unknown;
  finished_at?: unknown;
  created_at?: unknown;
}

async function readSidecar(inputPath: string): Promise<Sidecar | null> {
  const sidecarPath = `${inputPath}.meta.json`;
  let raw: string;
  try {
    raw = await readFile(sidecarPath, "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return null;
    }
    throw new PushInputError(`Cannot read the export sidecar: ${sidecarPath}`);
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Sidecar;
  } catch {
    throw new PushInputError(`The export sidecar is not valid JSON: ${sidecarPath}`);
  }
}

function sidecarTopicId(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value);
  }
  return null;
}

function sidecarChatId(value: unknown): string | undefined {
  if (typeof value === "string") return trimOptional(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function jsonlRecordToMessage(
  record: Record<string, unknown>,
  lineNumber: number,
): PushMessage {
  const id = record.id;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0
  ) {
    throw new PushInputError(
      `JSONL line ${lineNumber} has no numeric message id. ` +
        `Re-export with Message ID selected.`,
    );
  }
  if (typeof record.text !== "string") {
    throw new PushInputError(
      `JSONL line ${lineNumber} has no text field. Re-export with Text selected.`,
    );
  }

  const media =
    record.media && typeof record.media === "object"
      ? (record.media as Record<string, unknown>)
      : undefined;
  const senderId =
    typeof record.sender_id === "string"
      ? record.sender_id
      : typeof record.sender_id === "number"
        ? String(record.sender_id)
        : undefined;

  return {
    id,
    date: normalizedDate(record.date),
    text: record.text,
    ...(senderId === undefined ? {} : { senderId }),
    ...(typeof record.sender_name === "string"
      ? { senderName: record.sender_name }
      : {}),
    ...(typeof record.reply_to_id === "number"
      ? { replyToId: record.reply_to_id }
      : {}),
    ...(typeof record.thread_root_id === "number"
      ? { threadRootId: record.thread_root_id }
      : {}),
    ...(normalizedDate(record.edited_at) === null
      ? {}
      : { editedAt: normalizedDate(record.edited_at) as string }),
    ...(typeof record.media_path === "string"
      ? { mediaPath: record.media_path }
      : typeof media?.path === "string"
        ? { mediaPath: media.path }
        : {}),
    ...(typeof record.media_type === "string"
      ? { mediaType: record.media_type }
      : typeof media?.type === "string"
        ? { mediaType: media.type }
        : {}),
  };
}

async function readJsonl(
  inputPath: string,
  options: ReadPushSourceOptions,
): Promise<PushSource> {
  const sidecar = await readSidecar(inputPath);
  const chatIdCandidate =
    options.chatId ?? sidecarChatId(sidecar?.chat_id);
  let chatId: string | undefined;
  const chatTitle =
    trimOptional(options.chatTitle) ??
    trimOptional(sidecar?.chat_title) ??
    null;
  const topicId = sidecarTopicId(sidecar?.topic_id);
  const exportedAt =
    trimOptional(sidecar?.finished_at) ??
    trimOptional(sidecar?.created_at) ??
    null;

  const messages: PushMessage[] = [];
  let scanned = 0;
  let skipped = 0;
  let lineNumber = 0;
  let firstRecord = true;

  const stream = createReadStream(inputPath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      lineNumber += 1;
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new PushInputError(`JSONL line ${lineNumber} is not valid JSON.`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new PushInputError(
          `JSONL line ${lineNumber} is not a JSON object.`,
        );
      }
      const record = parsed as Record<string, unknown>;

      if (firstRecord) {
        firstRecord = false;
        if (record.type === "header") {
          throw new PushInputError(
            "Preset datasets cannot be pushed. Push a regular JSONL export " +
              "or a SQLite export instead.",
          );
        }
        if (
          typeof record.id !== "number" ||
          !Number.isSafeInteger(record.id) ||
          record.id <= 0
        ) {
          throw new PushInputError(
            "The input is not a regular JSONL message export: the first " +
              "record has no numeric message id. Preset datasets, chunk " +
              "folders, TOON and Markdown are not supported; use a JSONL or " +
              "SQLite export.",
          );
        }
      }

      // Validate the first record shape before requiring a chat id, so a
      // preset or a broken export reports the real problem even when the
      // sidecar and --chat-id are both missing.
      if (chatId === undefined) {
        chatId = requirePushChatId(chatIdCandidate, "the JSONL input");
      }

      const message = jsonlRecordToMessage(record, lineNumber);
      scanned += 1;
      if (message.text.trim() === "") {
        skipped += 1;
        continue;
      }
      messages.push(message);
      if (options.limit !== undefined && messages.length >= options.limit) {
        break;
      }
    }
  } catch (error) {
    if (error instanceof PushInputError) throw error;
    throw new PushInputError(`Cannot read the JSONL input: ${inputPath}`);
  } finally {
    lines.close();
    stream.close();
  }

  chatId ??= requirePushChatId(chatIdCandidate, "the JSONL input");
  return {
    chatId,
    chatTitle,
    topicId,
    sourceFormat: "jsonl",
    exportedAt,
    messages,
    scanned,
    skipped,
  };
}

interface SqliteMetaRow {
  key: string;
  value: string;
}

function readSqlite(
  inputPath: string,
  options: ReadPushSourceOptions,
): PushSource {
  let db: Database.Database;
  try {
    db = new Database(inputPath, { readonly: true, fileMustExist: true });
  } catch {
    throw new PushInputError(`Cannot open the SQLite input: ${inputPath}`);
  }

  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages'",
      )
      .get() as { name?: string } | undefined;
    if (!table) {
      throw new PushInputError(
        "The SQLite input has no messages table. Push a SQLite export " +
          "created by telegram-export.",
      );
    }

    const columns = new Set(
      (
        db.pragma("table_info(messages)") as Array<{ name: string }>
      ).map((column) => column.name),
    );
    if (!columns.has("id")) {
      throw new PushInputError(
        "Export has no message ids; re-export with Message ID selected.",
      );
    }
    if (!columns.has("text")) {
      throw new PushInputError(
        "The SQLite export has no text column. Re-export with Text selected.",
      );
    }
    const hasMediaTable = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media'",
        )
        .get(),
    );
    const column = (name: string, fallback = "NULL"): string =>
      columns.has(name) ? `m.${name}` : fallback;

    const meta = new Map<string, string>();
    const metaTable = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'export_meta'",
      )
      .get();
    if (metaTable) {
      const rows = db
        .prepare("SELECT key, value FROM export_meta")
        .all() as SqliteMetaRow[];
      for (const row of rows) {
        if (typeof row.key === "string" && typeof row.value === "string") {
          meta.set(row.key, row.value);
        }
      }
    }

    const chatId = requirePushChatId(
      options.chatId ?? trimOptional(meta.get("group_id")),
      "the SQLite input",
    );
    const chatTitle =
      trimOptional(options.chatTitle) ??
      trimOptional(meta.get("group")) ??
      null;
    const topicRaw = meta.get("topic_id");
    const topicId =
      topicRaw !== undefined && /^\d+$/.test(topicRaw.trim())
        ? Number(topicRaw)
        : null;

    const query = `
      SELECT
        m.id AS id,
        ${column("date")} AS date,
        ${column("sender_id")} AS sender_id,
        ${column("sender_name")} AS sender_name,
        ${column("reply_to_id")} AS reply_to_id,
        ${column("thread_root_id")} AS thread_root_id,
        ${column("edited_at")} AS edited_at,
        m.text AS text,
        ${hasMediaTable ? "md.path" : "NULL"} AS media_path,
        ${hasMediaTable ? "md.type" : "NULL"} AS media_type
      FROM messages m
      ${hasMediaTable ? "LEFT JOIN media md ON md.message_id = m.id" : ""}
      ORDER BY m.id
    `;

    const messages: PushMessage[] = [];
    let scanned = 0;
    let skipped = 0;
    let nonNullIds = 0;
    const iterator = db.prepare(query).iterate() as IterableIterator<
      Record<string, unknown>
    >;
    try {
      for (const row of iterator) {
        scanned += 1;
        const rawId = row.id;
        if (rawId === null || rawId === undefined) {
          skipped += 1;
          continue;
        }
        if (
          typeof rawId !== "number" ||
          !Number.isSafeInteger(rawId) ||
          rawId <= 0
        ) {
          throw new PushInputError(
            `The SQLite export contains a non-numeric message id. ` +
              `Re-export with Message ID selected.`,
          );
        }
        nonNullIds += 1;
        if (typeof row.text !== "string" || row.text.trim() === "") {
          skipped += 1;
          continue;
        }
        const editedAt = normalizedDate(row.edited_at);
        const replyToId = optionalPositiveId(row.reply_to_id, "reply_to_id");
        const threadRootId = optionalPositiveId(
          row.thread_root_id,
          "thread_root_id",
        );
        messages.push({
          id: rawId,
          date: normalizedDate(row.date),
          text: row.text,
          ...(typeof row.sender_id === "string"
            ? { senderId: row.sender_id }
            : {}),
          ...(typeof row.sender_name === "string"
            ? { senderName: row.sender_name }
            : {}),
          ...(replyToId === undefined ? {} : { replyToId }),
          ...(threadRootId === undefined ? {} : { threadRootId }),
          ...(editedAt === null ? {} : { editedAt }),
          ...(typeof row.media_path === "string"
            ? { mediaPath: row.media_path }
            : {}),
          ...(typeof row.media_type === "string"
            ? { mediaType: row.media_type }
            : {}),
        });
        if (options.limit !== undefined && messages.length >= options.limit) {
          break;
        }
      }
    } finally {
      // A limited read breaks out of the iterator. Finalizing it explicitly
      // lets db.close() run instead of reporting a busy connection.
      iterator.return?.();
    }

    if (scanned > 0 && nonNullIds === 0) {
      throw new PushInputError(
        "Export has no message ids; re-export with Message ID selected.",
      );
    }

    return {
      chatId,
      chatTitle,
      topicId,
      sourceFormat: "sqlite",
      exportedAt: trimOptional(meta.get("exported_at")) ?? null,
      messages,
      scanned,
      skipped,
    };
  } catch (error) {
    if (error instanceof PushInputError) throw error;
    throw new PushInputError(`Cannot read the SQLite input: ${inputPath}`);
  } finally {
    db.close();
  }
}

/**
 * Reads an existing export. The path must be a single JSONL file or a single
 * SQLite database. Chunk folders, TOON/Markdown and zstd inputs are rejected
 * before reading.
 */
export async function readPushSource(
  input: string,
  options: ReadPushSourceOptions = {},
): Promise<PushSource> {
  const inputPath = resolve(input);
  let info;
  try {
    info = await stat(inputPath);
  } catch {
    throw new PushInputError(`Input not found: ${inputPath}`);
  }
  if (info.isDirectory()) {
    throw new PushInputError(
      "Chunk folders cannot be pushed. Push a single JSONL or SQLite export.",
    );
  }
  if (!info.isFile()) {
    throw new PushInputError(`Input is not a file: ${inputPath}`);
  }

  const lower = inputPath.toLowerCase();
  if (lower.endsWith(".zst")) {
    throw new PushInputError(
      "Compressed (.zst) exports cannot be pushed. Re-export without " +
        "compression or decompress the file first.",
    );
  }
  const extension = extname(lower);
  if (extension === ".toon" || extension === ".md" || extension === ".markdown") {
    throw new PushInputError(
      `${extension} exports cannot be pushed. Use a JSONL or SQLite export.`,
    );
  }
  if (SQLITE_EXTENSIONS.has(extension)) {
    return readSqlite(inputPath, options);
  }
  return readJsonl(inputPath, options);
}
