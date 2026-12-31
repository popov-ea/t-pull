import { createReadStream } from "node:fs";
import { open, readFile, rm, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { decode } from "@toon-format/toon";
import Database from "better-sqlite3";
import { pathExists } from "./config.js";
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import {
  hashSettings,
  StateStore,
  type ExportStateRecord,
} from "./state.js";
import type { ThreadSeed } from "./threading.js";
import type { ExportSettings, OutputRecord } from "./types.js";

// Resume is limited to single-file outputs whose writer can continue without
// rewriting existing content: JSONL and SQLite. Chunked and compressed JSONL
// exports have different completion semantics and remain out of scope.
export function supportsResume(settings: ExportSettings): boolean {
  if (settings.preset || settings.plugin || settings.format === "plugin") {
    return false;
  }
  if (settings.chunking.enabled) return false;
  if (settings.format === "jsonl") return settings.compression === "none";
  return settings.format === "sqlite";
}

export function supportsJsonlResume(settings: ExportSettings): boolean {
  return (
    settings.preset === undefined &&
    settings.plugin === undefined &&
    settings.format === "jsonl" &&
    settings.compression === "none" &&
    !settings.chunking.enabled
  );
}

export function supportsSqliteResume(settings: ExportSettings): boolean {
  return (
    settings.preset === undefined &&
    settings.plugin === undefined &&
    settings.format === "sqlite" &&
    !settings.chunking.enabled
  );
}

/** Whether an existing plan can continue the export described by settings. */
export function resumeMatchesSettings(
  plan: ResumePlan,
  settings: ExportSettings,
): boolean {
  if (plan.kind === "jsonl") return supportsJsonlResume(settings);
  if (plan.kind === "sqlite") return supportsSqliteResume(settings);
  return false;
}

export type ResumeKind = "jsonl" | "sqlite";

export interface ResumeBase {
  readonly kind: ResumeKind;
  readonly available: boolean;
  readonly state: ExportStateRecord;
  readonly exportId: string;
  readonly outputPath: string;
  readonly partialPath: string;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
  readonly messageCount: number;
  /** Size of the partial file at the point resume will start from. */
  readonly bytes: number;
  /** Checkpointed token count. May be lower than the file suggests. */
  readonly tokens: number;
  readonly warnings: string[];
}

export interface JsonlResumeBase extends ResumeBase {
  readonly kind: "jsonl";
}

export interface JsonlResumePlan extends JsonlResumeBase {
  readonly available: true;
  readonly status: "available";
  /** First date visible in the retained partial records, when Date is selected. */
  readonly firstDate?: string;
}

export interface JsonlResumeBlocked extends JsonlResumeBase {
  readonly available: false;
  readonly status: "unavailable" | "unsafe";
  readonly reason: string;
}

export type JsonlResumeLookup = JsonlResumePlan | JsonlResumeBlocked;

export interface SqliteResumeBase extends ResumeBase {
  readonly kind: "sqlite";
}

export interface SqliteResumePlan extends SqliteResumeBase {
  readonly available: true;
  readonly status: "available";
  /** First date stored in the partial database, when Date is selected. */
  readonly firstDate?: string;
}

export interface SqliteResumeBlocked extends SqliteResumeBase {
  readonly available: false;
  readonly status: "unavailable" | "unsafe";
  readonly reason: string;
}

export type SqliteResumeLookup = SqliteResumePlan | SqliteResumeBlocked;

/** A resumable plan. Blocked lookups are deliberately excluded. */
export type ResumePlan = JsonlResumePlan | SqliteResumePlan;
export type ResumeLookup = JsonlResumeLookup | SqliteResumeLookup;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ScanResult {
  readonly size: number;
  readonly completeLines: number;
  /** Byte offset after the last complete non-empty line (including newline). */
  readonly lastRecordEnd: number;
  /** Byte offset after the state.message_count-th complete non-empty line. */
  readonly stateCountEnd: number | null;
  readonly firstLine?: Buffer;
  readonly lastLine?: Buffer;
  readonly hadTrailingPartial: boolean;
  readonly hadTrailingBlankLines: boolean;
}

function tryParseRecord(line: Buffer | undefined): OutputRecord | null {
  if (!line) return null;
  try {
    const value = JSON.parse(line.toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as OutputRecord;
  } catch {
    return null;
  }
}

function recordId(record: OutputRecord | null): number | null {
  if (!record) return null;
  return typeof record.id === "number" && Number.isSafeInteger(record.id)
    ? record.id
    : null;
}

function recordDate(record: OutputRecord | null): string | null {
  if (!record) return null;
  return typeof record.date === "string" && record.date ? record.date : null;
}

function isBlankLine(line: Buffer): boolean {
  for (const byte of line) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

async function scanPartial(path: string, stateCount: number): Promise<ScanResult> {
  const stats = await stat(path);
  const size = stats.size;

  let pending: Buffer[] = [];
  let pendingLength = 0;
  let lineStart = 0;
  let completeLines = 0;
  let lastRecordEnd = 0;
  let stateCountEnd: number | null = stateCount === 0 ? 0 : null;
  let firstLine: Buffer | undefined;
  let lastLine: Buffer | undefined;

  // @types/node types Readable's async iterator as AsyncIterator<any>; the
  // stream yields Buffers (no encoding is set), so say so explicitly.
  const stream = createReadStream(path) as AsyncIterable<Buffer>;
  for await (const chunk of stream) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        if (start < chunk.length) {
          pending.push(chunk.subarray(start));
          pendingLength += chunk.length - start;
        }
        break;
      }

      let line: Buffer;
      const segment = chunk.subarray(start, newline);
      if (pendingLength > 0) {
        line = Buffer.concat([...pending, segment]);
        pending = [];
        pendingLength = 0;
      } else {
        line = segment;
      }

      const lineEnd = lineStart + line.length + 1;
      if (line.length > 0 && !isBlankLine(line)) {
        completeLines += 1;
        firstLine ??= Buffer.from(line);
        lastLine = Buffer.from(line);
        lastRecordEnd = lineEnd;
        if (completeLines === stateCount) stateCountEnd = lineEnd;
      }
      lineStart = lineEnd;
      start = newline + 1;
    }
  }

  // Anything after the final newline is either a torn record or trailing
  // whitespace. It was never durably written as a complete JSONL line, so it
  // is removed before resuming.
  const hadTrailingPartial = pendingLength > 0;
  const hadTrailingBlankLines = lineStart > lastRecordEnd;

  return {
    size,
    completeLines,
    lastRecordEnd,
    stateCountEnd,
    firstLine,
    lastLine,
    hadTrailingPartial,
    hadTrailingBlankLines,
  };
}

async function truncatePartial(path: string, length: number): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.truncate(length);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

type JsonlResumeSeed = Omit<JsonlResumeBase, "warnings" | "available">;

function blocked(
  status: JsonlResumeBlocked["status"],
  reason: string,
  base: JsonlResumeSeed,
  warnings: string[] = [],
): JsonlResumeBlocked {
  return { ...base, available: false, status, reason, warnings };
}

function stateBase(
  state: ExportStateRecord,
  partialPath: string,
  outputPath: string,
): JsonlResumeSeed {
  return {
    kind: "jsonl",
    state,
    exportId: state.exportId,
    outputPath,
    partialPath,
    lastMessageId: state.lastMessageId,
    lastMessageDate: state.lastMessageDate,
    messageCount: state.messageCount,
    bytes: state.bytes,
    tokens: state.tokens,
  };
}

/**
 * Finds a resumable single-file JSONL export for the given settings and
 * output path. Returns null when no running export exists or when resume does
 * not apply. A blocked result explains why a running export cannot be resumed.
 *
 * The partial file is repaired before a plan is returned: a torn trailing line
 * and, when Message ID is not selected, rows newer than the state checkpoint
 * are truncated. Message IDs are never duplicated because resume always
 * continues after the retained last id.
 */
export async function findJsonlResumePlan(
  settings: ExportSettings,
  outputPath: string,
  store?: StateStore,
): Promise<JsonlResumeLookup | null> {
  if (!supportsJsonlResume(settings)) return null;

  const output = resolve(outputPath);
  const partialPath = `${output}.partial`;
  const ownStore = store ? undefined : new StateStore();
  const activeStore = store ?? ownStore!;

  try {
    const state = activeStore.getIncompleteExport({
      chatId: settings.group.id,
      outputPath: output,
      settingsHash: hashSettings(settings),
    });
    if (!state) return null;
    if (
      state.format !== "jsonl" ||
      state.compression !== "none" ||
      state.chunkingEnabled ||
      state.topicId !== settings.topicId
    ) {
      return null;
    }

    const base = stateBase(state, partialPath, output);
    const outputExists = await pathExists(output);
    const partialExists = await pathExists(partialPath);

    if (outputExists && !partialExists) {
      // The output was renamed into place but the process died before the
      // state row was completed. There is nothing left to append to.
      return null;
    }
    if (!partialExists) {
      return blocked(
        "unavailable",
        `The partial export file is missing: ${partialPath}`,
        base,
      );
    }
    const partialStat = await stat(partialPath);
    if (!partialStat.isFile()) {
      return blocked(
        "unavailable",
        `The partial export path is not a file: ${partialPath}`,
        base,
      );
    }
    if (outputExists) {
      return blocked(
        "unavailable",
        `The final output already exists alongside the partial export: ${output}`,
        base,
      );
    }

    const warnings: string[] = [];
    const scanned = await scanPartial(partialPath, state.messageCount);

    if (scanned.hadTrailingPartial) {
      warnings.push("Removed an incomplete trailing line from the partial export.");
    }
    if (scanned.hadTrailingBlankLines) {
      warnings.push("Removed trailing blank lines from the partial export.");
    }

    const idSelected = settings.fields.includes("id");
    const dateSelected = settings.fields.includes("date");
    const lastRecord = tryParseRecord(scanned.lastLine);
    const firstRecord = tryParseRecord(scanned.firstLine);
    const fileLastId = recordId(lastRecord);
    const fileLastDate = recordDate(lastRecord);
    const firstDate = dateSelected ? recordDate(firstRecord) ?? undefined : undefined;

    let targetBytes: number;
    let messageCount: number;
    let lastMessageId: number | null;
    let lastMessageDate: string | null;
    const tokens = state.tokens;

    if (idSelected) {
      if (state.lastMessageId !== null && fileLastId !== null) {
        if (fileLastId < state.lastMessageId) {
          return blocked(
            "unsafe",
            `The state database is ahead of the partial file: it recorded message ` +
              `#${state.lastMessageId}, but the file ends at #${fileLastId}. Resuming ` +
              `would skip messages.`,
            base,
          );
        }
      } else if (state.lastMessageId !== null && fileLastId === null) {
        return blocked(
          "unsafe",
          `The state database recorded message #${state.lastMessageId}, but the ` +
            `partial file has no readable message id. Resuming would skip messages.`,
          base,
        );
      } else if (state.lastMessageId === null && state.messageCount > 0) {
        return blocked(
          "unsafe",
          "The state database recorded messages without a last message id. " +
            "Resuming would duplicate messages.",
          base,
        );
      }

      if (scanned.completeLines > 0 && fileLastId === null) {
        return blocked(
          "unsafe",
          "The last record in the partial export has no numeric id, so the resume " +
            "point cannot be determined safely.",
          base,
        );
      }
      if (state.messageCount > scanned.completeLines) {
        return blocked(
          "unsafe",
          `The state database recorded ${state.messageCount} messages, but the ` +
            `partial file has only ${scanned.completeLines} complete lines. ` +
            `Resuming would start after messages that are not in the file.`,
          base,
        );
      }

      targetBytes = scanned.lastRecordEnd;
      messageCount = scanned.completeLines;
      lastMessageId = fileLastId;
      lastMessageDate =
        fileLastDate ??
        (state.lastMessageId !== null && state.lastMessageId === fileLastId
          ? state.lastMessageDate
          : null);

      if (!dateSelected && lastMessageDate === null) {
        warnings.push("The last message date is unknown because Date is not selected.");
      }
      if (scanned.completeLines > state.messageCount) {
        warnings.push(
          `The partial file contains ${scanned.completeLines} messages while the ` +
            `state checkpoint recorded ${state.messageCount}. The file is used as the ` +
            `source of truth; token totals may be undercounted until the next run.`,
        );
      }
    } else {
      if (state.messageCount > 0 && state.lastMessageId === null) {
        return blocked(
          "unsafe",
          "Message ID is not selected and the state database has no last message " +
            "id. Resuming would duplicate messages.",
          base,
        );
      }
      if (state.messageCount === 0 && state.lastMessageId !== null) {
        return blocked(
          "unsafe",
          "Message ID is not selected and the state database has a last message id " +
            "without a message count. Resuming would skip messages.",
          base,
        );
      }
      if (scanned.completeLines < state.messageCount) {
        return blocked(
          "unsafe",
          `The state database recorded ${state.messageCount} messages, but the ` +
            `partial file has only ${scanned.completeLines} complete lines. ` +
            `Resuming would start after messages that are not in the file.`,
          base,
        );
      }

      targetBytes = scanned.stateCountEnd ?? 0;
      messageCount = state.messageCount;
      lastMessageId = state.lastMessageId;
      lastMessageDate = state.lastMessageDate;

      if (scanned.completeLines > state.messageCount) {
        warnings.push(
          `Removed ${scanned.completeLines - state.messageCount} message(s) written ` +
            `after the last state checkpoint because Message ID is not selected.`,
        );
      }
      if (!dateSelected && lastMessageDate === null) {
        warnings.push("The last message date is unknown because Date is not selected.");
      }
    }

    if (targetBytes < scanned.size) {
      await truncatePartial(partialPath, targetBytes);
    }

    return {
      ...base,
      available: true,
      status: "available",
      lastMessageId,
      lastMessageDate,
      messageCount,
      bytes: targetBytes,
      tokens,
      firstDate,
      warnings,
    };
  } finally {
    ownStore?.close();
  }
}

type SqliteResumeSeed = Omit<SqliteResumeBase, "warnings" | "available">;

function blockedSqlite(
  status: SqliteResumeBlocked["status"],
  reason: string,
  base: SqliteResumeSeed,
  warnings: string[] = [],
): SqliteResumeBlocked {
  return { ...base, available: false, status, reason, warnings };
}

function sqliteStateBase(
  state: ExportStateRecord,
  partialPath: string,
  outputPath: string,
): SqliteResumeSeed {
  return {
    kind: "sqlite",
    state,
    exportId: state.exportId,
    outputPath,
    partialPath,
    lastMessageId: state.lastMessageId,
    lastMessageDate: state.lastMessageDate,
    messageCount: state.messageCount,
    bytes: state.bytes,
    tokens: state.tokens,
  };
}

function parseMetaInteger(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isReadonlyRecoveryError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "SQLITE_READONLY" || code === "SQLITE_READONLY_RECOVERY";
}

/**
 * Opens the partial database read-only. A process killed in the middle of a
 * SQLite transaction can leave a hot rollback journal; SQLite needs one
 * writable connection to roll the incomplete transaction back before the
 * database can be inspected. That recovery does not add or remove exported
 * messages.
 */
function openSqlitePartial(path: string): Database.Database {
  return new Database(path, { readonly: true, fileMustExist: true });
}

function recoverSqlitePartial(path: string): void {
  const recovery = new Database(path, { fileMustExist: true });
  try {
    // Reading forces SQLite to roll back a hot journal before the connection
    // is closed.
    recovery.prepare("SELECT COUNT(*) FROM sqlite_master").get();
  } finally {
    recovery.close();
  }
}

interface SqliteInspection {
  readonly messageCount: number;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
  readonly firstDate?: string;
  readonly tokens: number;
  readonly warnings: string[];
}

type SqliteInspectionResult =
  | { readonly ok: true; readonly data: SqliteInspection }
  | {
      readonly ok: false;
      readonly status: "unavailable" | "unsafe";
      readonly reason: string;
    };

/**
 * Reads the partial SQLite database itself. The database is the source of
 * truth for the row count and the last exported message id; the state row only
 * supplies the checkpoint totals and detects a database that fell behind.
 */
function inspectSqlitePartial(
  partialPath: string,
  settings: ExportSettings,
  state: ExportStateRecord,
  mayRecover = true,
): SqliteInspectionResult {
  let db: Database.Database | undefined;
  try {
    db = openSqlitePartial(partialPath);

    const integrityRows = db.pragma("quick_check") as Array<{ quick_check: string }>;
    const integrity = integrityRows.map((row) => row.quick_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      return {
        ok: false,
        status: "unavailable",
        reason:
          `The partial SQLite database failed its integrity check: ` +
          `${integrity.slice(0, 3).join("; ") || "no result"}.`,
      };
    }

    const version = db.pragma("user_version", { simple: true }) as number;
    if (version > OUTPUT_SCHEMA_VERSION) {
      return {
        ok: false,
        status: "unavailable",
        reason:
          `The partial SQLite database schema version ${version} is newer than ` +
          `supported version ${OUTPUT_SCHEMA_VERSION}.`,
      };
    }

    const objects = new Set(
      (
        db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type IN ('table', 'view')`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    for (const required of ["messages", "export_meta", "messages_fts"]) {
      if (!objects.has(required)) {
        return {
          ok: false,
          status: "unavailable",
          reason:
            `The partial SQLite database is missing the ${required} ` +
            `${required === "messages_fts" ? "index" : "table"}.`,
        };
      }
    }

    const messageColumns = new Set(
      (
        db.prepare("PRAGMA table_info(messages)").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    const missingColumns = [
      "id",
      "date",
      "sender_id",
      "sender_name",
      "reply_to_id",
      "reply_to_exported",
      "thread_root_id",
      "edited_at",
      "text",
    ].filter((column) => !messageColumns.has(column));
    if (missingColumns.length > 0) {
      return {
        ok: false,
        status: "unavailable",
        reason:
          `The partial SQLite database is missing the messages column(s): ` +
          `${missingColumns.join(", ")}.`,
      };
    }

    const metaColumns = new Set(
      (
        db.prepare("PRAGMA table_info(export_meta)").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    if (!metaColumns.has("key") || !metaColumns.has("value")) {
      return {
        ok: false,
        status: "unavailable",
        reason: "The partial SQLite database has an invalid export_meta table.",
      };
    }

    const ftsColumns = new Set(
      (
        db.prepare("PRAGMA table_info(messages_fts)").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name),
    );
    if (!ftsColumns.has("text") || !ftsColumns.has("sender_name")) {
      return {
        ok: false,
        status: "unavailable",
        reason:
          "The partial SQLite database has an invalid messages_fts index.",
      };
    }

    const duplicate = db
      .prepare(
        `SELECT id, COUNT(*) AS count FROM messages
         WHERE id IS NOT NULL
         GROUP BY id HAVING COUNT(*) > 1
         LIMIT 1`,
      )
      .get() as { id: number; count: number } | undefined;
    if (duplicate) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          `The partial SQLite database contains ${duplicate.count} rows for ` +
          `message #${duplicate.id}. Resuming would leave duplicate messages.`,
      };
    }

    const stats = db
      .prepare("SELECT COUNT(*) AS count, MAX(id) AS maxId FROM messages")
      .get() as { count: number; maxId: number | null };
    const messageCount = Number(stats.count);
    const lastMessageId =
      stats.maxId === null || stats.maxId === undefined
        ? null
        : Number(stats.maxId);
    if (!Number.isSafeInteger(messageCount) || messageCount < 0) {
      return {
        ok: false,
        status: "unavailable",
        reason: "The partial SQLite database has an invalid message count.",
      };
    }
    if (
      lastMessageId !== null &&
      (!Number.isSafeInteger(lastMessageId) || lastMessageId < 0)
    ) {
      return {
        ok: false,
        status: "unavailable",
        reason: "The partial SQLite database has an invalid last message id.",
      };
    }

    const idSelected = settings.fields.includes("id");
    const dateSelected = settings.fields.includes("date");

    if (state.messageCount > messageCount) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          `The state database is ahead of the partial SQLite database: it ` +
          `recorded ${state.messageCount} messages, but the database has ` +
          `${messageCount}. Resuming would skip messages.`,
      };
    }
    if (state.lastMessageId !== null && messageCount === 0) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          `The state database recorded message #${state.lastMessageId}, but the ` +
          `partial SQLite database is empty. Resuming would skip messages.`,
      };
    }

    let resumeAfterId: number | null;
    if (idSelected) {
      if (messageCount > 0 && lastMessageId === null) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            "The partial SQLite database contains messages without ids, so the " +
            "resume point cannot be determined safely.",
        };
      }
      if (
        state.lastMessageId !== null &&
        lastMessageId !== null &&
        lastMessageId < state.lastMessageId
      ) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            `The state database is ahead of the partial SQLite database: it ` +
            `recorded message #${state.lastMessageId}, but the database ends at ` +
            `#${lastMessageId}. Resuming would skip messages.`,
        };
      }
      resumeAfterId = lastMessageId;
    } else {
      if (messageCount > 0 && state.lastMessageId === null) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            "Message ID is not selected and the state database has no last " +
            "message id. Resuming would duplicate messages.",
        };
      }
      if (messageCount > state.messageCount) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            `Message ID is not selected and the partial SQLite database has ` +
            `${messageCount} messages while the state checkpoint recorded ` +
            `${state.messageCount}. The last exported id is unknown, so ` +
            `resuming would duplicate messages.`,
        };
      }
      resumeAfterId = state.lastMessageId;
    }

    let lastMessageDate: string | null = null;
    if (dateSelected && messageCount > 0) {
      let row: { date: string | null } | undefined;
      if (idSelected && resumeAfterId !== null) {
        row = db
          .prepare("SELECT date FROM messages WHERE id = ?")
          .get(resumeAfterId) as { date: string | null } | undefined;
      } else {
        row = db
          .prepare("SELECT date FROM messages ORDER BY rowid DESC LIMIT 1")
          .get() as { date: string | null } | undefined;
      }
      if (typeof row?.date === "string" && row.date) lastMessageDate = row.date;
    }
    if (
      lastMessageDate === null &&
      state.lastMessageId !== null &&
      state.lastMessageId === resumeAfterId
    ) {
      lastMessageDate = state.lastMessageDate;
    }

    const firstRow = db
      .prepare("SELECT MIN(date) AS firstDate FROM messages")
      .get() as { firstDate: string | null };
    const firstDate =
      typeof firstRow.firstDate === "string" && firstRow.firstDate
        ? firstRow.firstDate
        : undefined;

    const meta = new Map(
      (
        db.prepare("SELECT key, value FROM export_meta").all() as Array<{
          key: string;
          value: string;
        }>
      ).map((row) => [row.key, row.value]),
    );
    // A checkpoint writes coherent totals into export_meta. Prefer them over
    // the state row when they describe exactly the rows still in the database;
    // otherwise fall back to the last state checkpoint, which may undercount.
    let tokens = state.tokens;
    const metaCount = parseMetaInteger(meta.get("message_count"));
    const metaTokens = parseMetaInteger(meta.get("total_tokens"));
    if (metaCount === messageCount && metaTokens !== null) tokens = metaTokens;

    const warnings: string[] = [];
    if (messageCount > state.messageCount) {
      warnings.push(
        `The partial SQLite database contains ${messageCount} messages while ` +
          `the state checkpoint recorded ${state.messageCount}. The database is ` +
          `used as the source of truth; token totals may be undercounted until ` +
          `the next run.`,
      );
    }
    if (!dateSelected && lastMessageDate === null) {
      warnings.push("The last message date is unknown because Date is not selected.");
    }
    if (!idSelected && (settings.threading ?? "flat") !== "flat") {
      warnings.push(
        "Message ID is not selected, so thread state cannot be reconstructed " +
          "from the partial SQLite database; thread columns for new messages may " +
          "differ from a clean run.",
      );
    }

    return {
      ok: true,
      data: {
        messageCount,
        lastMessageId: resumeAfterId,
        lastMessageDate,
        firstDate,
        tokens,
        warnings,
      },
    };
  } catch (error) {
    if (mayRecover && isReadonlyRecoveryError(error)) {
      try {
        recoverSqlitePartial(partialPath);
        return inspectSqlitePartial(partialPath, settings, state, false);
      } catch {
        // Fall through to the unavailable result below.
      }
    }
    return {
      ok: false,
      status: "unavailable",
      reason:
        `The partial SQLite database cannot be read: ${errorMessage(error)}.`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Closing an inspection handle never invalidates the plan.
    }
  }
}

/**
 * Finds a resumable single-file SQLite export. The partial database is the
 * source of truth for the row count and last exported message id; the state
 * database detects a partial that fell behind its checkpoint.
 */
export async function findSqliteResumePlan(
  settings: ExportSettings,
  outputPath: string,
  store?: StateStore,
): Promise<SqliteResumeLookup | null> {
  if (!supportsSqliteResume(settings)) return null;

  const output = resolve(outputPath);
  const partialPath = `${output}.partial`;
  const ownStore = store ? undefined : new StateStore();
  const activeStore = store ?? ownStore!;

  try {
    const state = activeStore.getIncompleteExport({
      chatId: settings.group.id,
      outputPath: output,
      settingsHash: hashSettings(settings),
    });
    if (!state) return null;
    if (
      state.format !== "sqlite" ||
      state.chunkingEnabled ||
      state.topicId !== settings.topicId
    ) {
      return null;
    }

    const base = sqliteStateBase(state, partialPath, output);
    const outputExists = await pathExists(output);
    const partialExists = await pathExists(partialPath);

    if (outputExists && !partialExists) {
      // The database was renamed into place but the process died before the
      // state row was completed. There is nothing left to append to.
      return null;
    }
    if (!partialExists) {
      return blockedSqlite(
        "unavailable",
        `The partial SQLite database is missing: ${partialPath}`,
        base,
      );
    }
    const partialStat = await stat(partialPath);
    if (!partialStat.isFile()) {
      return blockedSqlite(
        "unavailable",
        `The partial SQLite path is not a file: ${partialPath}`,
        base,
      );
    }
    if (outputExists) {
      return blockedSqlite(
        "unavailable",
        `The final output already exists alongside the partial database: ${output}`,
        base,
      );
    }

    const inspected = inspectSqlitePartial(partialPath, settings, state);
    if (!inspected.ok) {
      return blockedSqlite(inspected.status, inspected.reason, base);
    }

    const bytes = (await stat(partialPath)).size;
    return {
      ...base,
      available: true,
      status: "available",
      messageCount: inspected.data.messageCount,
      lastMessageId: inspected.data.lastMessageId,
      lastMessageDate: inspected.data.lastMessageDate,
      bytes,
      tokens: inspected.data.tokens,
      firstDate: inspected.data.firstDate,
      warnings: inspected.data.warnings,
    };
  } finally {
    ownStore?.close();
  }
}

/**
 * Reads the ids and thread roots already present in a resumable SQLite
 * database. Nested and both threading modes need them to classify replies that
 * cross the resume boundary exactly like a clean run.
 */
export function loadSqliteThreadSeeds(plan: SqliteResumePlan): ThreadSeed[] {
  return loadSqliteThreadSeedsFromPath(plan.partialPath);
}

/**
 * Reads the ids and thread roots already present in a SQLite output database.
 * Incremental exports use the finished database as their seed source.
 */
export function loadSqliteThreadSeedsFromPath(path: string): ThreadSeed[] {
  const db = new Database(path, {
    readonly: true,
    fileMustExist: true,
  });
  try {
    const rows = db
      .prepare(
        `SELECT id, thread_root_id AS threadRootId FROM messages
         WHERE id IS NOT NULL
         ORDER BY rowid`,
      )
      .all() as Array<{ id: number; threadRootId: number | null }>;
    return rows
      .filter((row) => Number.isSafeInteger(row.id))
      .map((row) => ({ id: row.id, threadRootId: row.threadRootId }));
  } finally {
    db.close();
  }
}

function threadSeedFromRecord(value: unknown): ThreadSeed | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return null;
  const threadRootId = record.thread_root_id;
  if (threadRootId === null) return { id, threadRootId: null };
  if (
    typeof threadRootId === "number" &&
    Number.isSafeInteger(threadRootId)
  ) {
    return { id, threadRootId };
  }
  return null;
}

/**
 * Reads id/thread-root pairs from a finished JSONL output. Malformed lines and
 * records without thread fields are ignored, so flat outputs simply yield no
 * seeds.
 */
export async function loadJsonlThreadSeedsFromPath(
  path: string,
): Promise<ThreadSeed[]> {
  const seeds: ThreadSeed[] = [];
  const input = createReadStream(path);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        continue;
      }
      const seed = threadSeedFromRecord(parsed);
      if (seed) seeds.push(seed);
    }
    return seeds;
  } finally {
    lines.close();
    input.destroy();
  }
}

/**
 * Reads id/thread-root pairs from a finished TOON output. A document without
 * thread columns yields no seeds.
 */
export async function loadToonThreadSeedsFromPath(
  path: string,
): Promise<ThreadSeed[]> {
  const decoded = decode(await readFile(path, "utf8")) as {
    messages?: unknown;
  };
  if (!Array.isArray(decoded?.messages)) return [];
  const seeds: ThreadSeed[] = [];
  for (const row of decoded.messages) {
    const seed = threadSeedFromRecord(row);
    if (seed) seeds.push(seed);
  }
  return seeds;
}

/**
 * Finds a resumable export for the given settings. Dispatch is based on the
 * output format; formats without a crash-safe append path return null.
 */
export async function findResumePlan(
  settings: ExportSettings,
  outputPath: string,
  store?: StateStore,
): Promise<ResumeLookup | null> {
  if (!supportsResume(settings)) return null;
  return settings.format === "sqlite"
    ? findSqliteResumePlan(settings, outputPath, store)
    : findJsonlResumePlan(settings, outputPath, store);
}

/**
 * Abandons the running state row and removes the single-file leftovers for the
 * same output path. The final output file is never deleted.
 */
export async function discardResume(
  plan: ResumeLookup,
  store?: StateStore,
): Promise<void> {
  const ownStore = store ? undefined : new StateStore();
  const activeStore = store ?? ownStore!;

  try {
    const current = activeStore.getExport(plan.exportId);
    if (current && current.status === "running") {
      activeStore.abandonExport(plan.exportId);
    } else if (current && current.status !== "abandoned") {
      throw new Error(
        `The unfinished export is no longer running (status: ${current.status}). ` +
          "Go back and check for an unfinished export again.",
      );
    }
  } finally {
    ownStore?.close();
  }

  for (const path of [
    plan.partialPath,
    `${plan.partialPath}.raw`,
    `${plan.partialPath}.rows`,
    // A SQLite database killed mid-transaction can leave a rollback journal or
    // WAL side files. They are not part of the export and must go with it.
    `${plan.partialPath}-journal`,
    `${plan.partialPath}-wal`,
    `${plan.partialPath}-shm`,
  ]) {
    await rm(path, { force: true, recursive: true });
  }

  const metaPath = `${plan.outputPath}.meta.json`;
  try {
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as {
      export_id?: unknown;
      status?: unknown;
    };
    // Never remove the sidecar of a different, completed export that happens
    // to live at the same output path.
    if (meta?.status === "complete" && meta.export_id !== plan.exportId) return;
  } catch {
    // Missing or unreadable sidecars are leftovers and can be removed.
  }
  await rm(metaPath, { force: true });
}

/** @deprecated Use discardResume. */
export async function discardJsonlResume(
  plan: JsonlResumeLookup,
  store?: StateStore,
): Promise<void> {
  await discardResume(plan, store);
}

/** @deprecated Use discardResume. */
export async function discardSqliteResume(
  plan: SqliteResumeLookup,
  store?: StateStore,
): Promise<void> {
  await discardResume(plan, store);
}
