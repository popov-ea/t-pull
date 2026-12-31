import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { decode } from "@toon-format/toon";
import Database from "better-sqlite3";
import { pathExists } from "./config.js";
import { isMediaEnabled } from "./media.js";
import { toonFields } from "./render.js";
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import {
  hashSettings,
  StateStore,
  type ExportStateRecord,
} from "./state.js";
import {
  DEFAULT_THREADING,
  type ExportFormat,
  type ExportSettings,
  type OutputRecord,
} from "./types.js";

/**
 * Incremental exports append to a finished single-file output. Chunked and
 * compressed outputs have completion semantics that cannot be extended
 * safely, so they are rejected rather than approximated.
 */
export function supportsIncremental(settings: ExportSettings): boolean {
  if (settings.preset || settings.plugin || settings.format === "plugin") {
    return false;
  }
  if (settings.chunking.enabled) return false;
  if (settings.compression !== "none") return false;
  return (
    settings.format === "jsonl" ||
    settings.format === "toon" ||
    settings.format === "markdown" ||
    settings.format === "sqlite"
  );
}

export interface IncrementalPlan {
  readonly kind: ExportFormat;
  readonly available: true;
  readonly status: "available";
  readonly state: ExportStateRecord;
  readonly exportId: string;
  readonly outputPath: string;
  readonly format: ExportFormat;
  readonly messageCount: number;
  /** Size of the finished output this run appends to. */
  readonly bytes: number;
  /** Checkpointed token count. May lag behind the output file. */
  readonly tokens: number;
  readonly firstDate?: string;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
  readonly warnings: string[];
}

export interface IncrementalBlocked {
  readonly kind: ExportFormat;
  readonly available: false;
  readonly status: "unavailable" | "unsafe";
  readonly reason: string;
  readonly warnings: string[];
  readonly outputPath: string;
  readonly format: ExportFormat;
  readonly state?: ExportStateRecord;
  readonly exportId?: string;
  readonly messageCount?: number;
  readonly bytes?: number;
  readonly tokens?: number;
  readonly firstDate?: string;
  readonly lastMessageId?: number | null;
  readonly lastMessageDate?: string | null;
}

export type IncrementalLookup = IncrementalPlan | IncrementalBlocked;

interface IncrementalBase {
  readonly kind: ExportFormat;
  readonly format: ExportFormat;
  readonly outputPath: string;
  readonly state?: ExportStateRecord;
  readonly exportId?: string;
  readonly messageCount?: number;
  readonly bytes?: number;
  readonly tokens?: number;
  readonly firstDate?: string;
  readonly lastMessageId?: number | null;
  readonly lastMessageDate?: string | null;
}

interface IncrementalData {
  readonly messageCount: number;
  readonly bytes: number;
  readonly tokens: number;
  readonly firstDate?: string;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
  readonly warnings: string[];
}

type Inspection =
  | { readonly ok: true; readonly data: IncrementalData }
  | {
      readonly ok: false;
      readonly status: "unavailable" | "unsafe";
      readonly reason: string;
      readonly warnings?: string[];
    };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function blocked(
  status: IncrementalBlocked["status"],
  reason: string,
  base: IncrementalBase,
  warnings: string[] = [],
): IncrementalBlocked {
  return { ...base, available: false, status, reason, warnings };
}

function relPath(path: string): string {
  return resolve(path);
}

function stateBase(
  state: ExportStateRecord,
  format: ExportFormat,
  outputPath: string,
): IncrementalBase {
  return {
    kind: format,
    format,
    outputPath,
    state,
    exportId: state.exportId,
    messageCount: state.messageCount,
    bytes: state.bytes,
    tokens: state.tokens,
    firstDate: state.firstMessageDate ?? undefined,
    lastMessageId: state.lastMessageId,
    lastMessageDate: state.lastMessageDate,
  };
}

function isNewerExport(
  candidate: ExportStateRecord,
  current: ExportStateRecord | null,
): boolean {
  if (!current) return true;
  const candidateFinished = candidate.finishedAt ?? "";
  const currentFinished = current.finishedAt ?? "";
  if (candidateFinished !== currentFinished) {
    return candidateFinished > currentFinished;
  }
  return candidate.id > current.id;
}

function availablePlan(
  base: IncrementalBase,
  data: IncrementalData,
): IncrementalPlan | IncrementalBlocked {
  if (data.messageCount > 0 && data.lastMessageId === null) {
    return blocked(
      "unsafe",
      `The previous output contains ${data.messageCount} messages but no last ` +
        "message id, so the incremental start point cannot be determined safely.",
      base,
      data.warnings,
    );
  }
  if (!base.state || !base.exportId) {
    return blocked(
      "unavailable",
      "No completed export was found for this output. Run a full export first.",
      base,
      data.warnings,
    );
  }
  return {
    kind: base.kind,
    available: true,
    status: "available",
    state: base.state,
    exportId: base.exportId,
    outputPath: base.outputPath,
    format: base.format,
    messageCount: data.messageCount,
    bytes: data.bytes,
    tokens: data.tokens,
    firstDate: data.firstDate,
    lastMessageId: data.lastMessageId,
    lastMessageDate: data.lastMessageDate,
    warnings: data.warnings,
  };
}

interface JsonlScan {
  readonly size: number;
  readonly completeLines: number;
  /** Byte offset after the last complete non-empty line (including newline). */
  readonly lastRecordEnd: number;
  readonly firstLine?: Buffer;
  readonly lastLine?: Buffer;
  readonly hadTrailingPartial: boolean;
  readonly hadTrailingBlankLines: boolean;
}

function isBlankLine(line: Buffer): boolean {
  for (const byte of line) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

async function scanJsonl(path: string): Promise<JsonlScan> {
  const stats = await stat(path);
  const size = stats.size;

  let pending: Buffer[] = [];
  let pendingLength = 0;
  let lineStart = 0;
  let completeLines = 0;
  let lastRecordEnd = 0;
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
      }
      lineStart = lineEnd;
      start = newline + 1;
    }
  }

  return {
    size,
    completeLines,
    lastRecordEnd,
    firstLine,
    lastLine,
    hadTrailingPartial: pendingLength > 0,
    hadTrailingBlankLines: lineStart > lastRecordEnd,
  };
}

async function truncateFile(path: string, length: number): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.truncate(length);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function parseJsonlRecord(line: Buffer | undefined): OutputRecord | null {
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

async function inspectJsonl(
  outputPath: string,
  settings: ExportSettings,
  state: ExportStateRecord,
): Promise<Inspection> {
  const scan = await scanJsonl(outputPath);
  const warnings: string[] = [];
  if (scan.hadTrailingPartial) {
    warnings.push(
      "Removed an incomplete trailing line from the output before appending.",
    );
  }
  if (scan.hadTrailingBlankLines) {
    warnings.push(
      "Removed trailing blank lines from the output before appending.",
    );
  }

  const idSelected = settings.fields.includes("id");
  const dateSelected = settings.fields.includes("date");
  const lastRecord = parseJsonlRecord(scan.lastLine);
  const firstRecord = parseJsonlRecord(scan.firstLine);
  const fileLastId = recordId(lastRecord);
  const fileLastDate = recordDate(lastRecord);

  let messageCount: number;
  let lastMessageId: number | null;
  let lastMessageDate: string | null;
  const tokens = state.tokens;

  if (idSelected) {
    if (scan.completeLines > 0 && fileLastId === null) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          "The last record in the output has no numeric id, so the incremental " +
          "start point cannot be determined safely.",
      };
    }

    messageCount = scan.completeLines;
    lastMessageId = fileLastId;
    lastMessageDate =
      fileLastDate ??
      (state.lastMessageId !== null && state.lastMessageId === fileLastId
        ? state.lastMessageDate
        : null);

    if (scan.completeLines > state.messageCount) {
      warnings.push(
        `The output file contains ${scan.completeLines} messages while the state ` +
          `checkpoint recorded ${state.messageCount}. The file is used as the ` +
          "source of truth; token totals may be undercounted until the next run.",
      );
    } else if (scan.completeLines < state.messageCount) {
      warnings.push(
        `The output file contains ${scan.completeLines} messages while the state ` +
          `checkpoint recorded ${state.messageCount}. The file's last message is ` +
          "used; missing messages will be fetched again.",
      );
    }
    if (!dateSelected && lastMessageDate === null) {
      warnings.push(
        "The last message date is unknown because Date is not selected.",
      );
    }
  } else {
    if (scan.completeLines !== state.messageCount) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          `Message ID is not selected and the output file has ${scan.completeLines} ` +
          `messages while the state checkpoint recorded ${state.messageCount}. ` +
          "The last exported id cannot be verified, so appending could duplicate " +
          "or skip messages.",
      };
    }
    messageCount = state.messageCount;
    lastMessageId = state.lastMessageId;
    lastMessageDate = state.lastMessageDate;
    if (messageCount > 0 && lastMessageId === null) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          "Message ID is not selected and the state checkpoint has no last message " +
          "id, so appending could duplicate messages.",
      };
    }
    if (!dateSelected && lastMessageDate === null) {
      warnings.push(
        "The last message date is unknown because Date is not selected.",
      );
    }
  }

  if (messageCount > 0 && lastMessageId === null) {
    return {
      ok: false,
      status: "unsafe",
      reason:
        "The previous output has messages but no last message id, so appending " +
        "could duplicate messages.",
    };
  }

  const firstDate =
    state.firstMessageDate ??
    (dateSelected ? recordDate(firstRecord) ?? undefined : undefined);

  if (scan.lastRecordEnd < scan.size) {
    await truncateFile(outputPath, scan.lastRecordEnd);
  }

  return {
    ok: true,
    data: {
      messageCount,
      bytes: scan.lastRecordEnd,
      tokens,
      firstDate,
      lastMessageId,
      lastMessageDate,
      warnings,
    },
  };
}

interface ToonInfo {
  readonly meta: Record<string, unknown>;
  readonly metaCount: number | null;
  readonly headerLine: string;
  readonly fields: string[];
  readonly declaredCount: number;
  readonly rowCount: number;
  readonly firstRow?: string;
  readonly lastRow?: string;
}

function parseToonDocument(content: string): ToonInfo | null {
  const lines = content.split("\n");
  const headerIndex = lines.findIndex((line) => /^messages(?:\[|:)/.test(line));
  if (headerIndex < 0) return null;

  const headerLine = lines[headerIndex];
  let fields: string[] = [];
  let declaredCount = 0;
  if (!/^messages:\s*\[\]\s*$/.test(headerLine)) {
    const match = /^messages\[(\d+)\]\{([^}]*)\}:\s*$/.exec(headerLine);
    if (!match) return null;
    declaredCount = Number(match[1]);
    fields = match[2].split(",").filter(Boolean);
    if (!Number.isSafeInteger(declaredCount) || declaredCount < 0) return null;
  }

  let meta: Record<string, unknown>;
  try {
    const decoded = decode(lines.slice(0, headerIndex).join("\n")) as {
      meta?: unknown;
    };
    if (!decoded?.meta || typeof decoded.meta !== "object") return null;
    meta = decoded.meta as Record<string, unknown>;
  } catch {
    return null;
  }

  const rawCount = meta.message_count;
  const metaCount =
    typeof rawCount === "number" && Number.isSafeInteger(rawCount)
      ? rawCount
      : typeof rawCount === "string" && /^\d+$/.test(rawCount)
        ? Number(rawCount)
        : null;

  const rows = lines.slice(headerIndex + 1).filter((line) => line.length > 0);
  return {
    meta,
    metaCount,
    headerLine,
    fields,
    declaredCount,
    rowCount: rows.length,
    firstRow: rows[0],
    lastRow: rows[rows.length - 1],
  };
}

function decodeToonRow(
  fields: readonly string[],
  row: string | undefined,
): OutputRecord | null {
  if (!row || fields.length === 0) return null;
  const header = `messages[1]{${fields.join(",")}}:`;
  try {
    const decoded = decode(`${header}\n${row}\n`) as {
      messages?: readonly unknown[];
    };
    const messages = decoded?.messages;
    if (!messages || messages.length !== 1) return null;
    const value = messages[0];
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as OutputRecord;
  } catch {
    return null;
  }
}

async function inspectToon(
  outputPath: string,
  settings: ExportSettings,
  state: ExportStateRecord,
): Promise<Inspection> {
  const stats = await stat(outputPath);
  const info = parseToonDocument(await readFile(outputPath, "utf8"));
  if (!info) {
    return {
      ok: false,
      status: "unavailable",
      reason:
        "The TOON output has no readable meta block or messages header, so it " +
        "cannot be extended.",
    };
  }

  const expectedFields = toonFields(
    settings.fields,
    settings.threading ?? DEFAULT_THREADING,
    isMediaEnabled(settings.media),
  );
  if (
    info.rowCount > 0 &&
    (info.fields.length !== expectedFields.length ||
      info.fields.some((field, index) => field !== expectedFields[index]))
  ) {
    return {
      ok: false,
      status: "unsafe",
      reason:
        "The TOON messages header does not match the selected fields and " +
        "threading, so appending would produce a mixed document.",
    };
  }

  const warnings: string[] = [];
  if (info.declaredCount !== info.rowCount) {
    warnings.push(
      `The TOON messages header declares ${info.declaredCount} rows but the file ` +
        `has ${info.rowCount}. The rows are used as the source of truth.`,
    );
  }
  if (info.metaCount !== null && info.metaCount !== info.rowCount) {
    warnings.push(
      `The TOON metadata records ${info.metaCount} messages while the file has ` +
        `${info.rowCount}. The file rows are used as the source of truth.`,
    );
  }
  if (info.rowCount > state.messageCount) {
    warnings.push(
      `The TOON output contains ${info.rowCount} messages while the state ` +
        `checkpoint recorded ${state.messageCount}. The file is used as the ` +
        "source of truth; token totals may be undercounted until the next run.",
    );
  } else if (info.rowCount < state.messageCount) {
    warnings.push(
      `The TOON output contains ${info.rowCount} messages while the state ` +
        `checkpoint recorded ${state.messageCount}. The file's last message is ` +
        "used; missing messages will be fetched again.",
    );
  }

  const idSelected = settings.fields.includes("id");
  const dateSelected = settings.fields.includes("date");
  let messageCount: number;
  let lastMessageId: number | null;
  let lastMessageDate: string | null;

  if (idSelected) {
    const lastRecord = decodeToonRow(expectedFields, info.lastRow);
    const lastId = recordId(lastRecord);
    if (info.rowCount > 0 && lastId === null) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          "The last TOON row has no numeric id, so the incremental start point " +
          "cannot be determined safely.",
      };
    }
    messageCount = info.rowCount;
    lastMessageId = lastId;
    lastMessageDate =
      recordDate(lastRecord) ??
      (state.lastMessageId !== null && state.lastMessageId === lastId
        ? state.lastMessageDate
        : null);
  } else {
    if (info.rowCount !== state.messageCount) {
      return {
        ok: false,
        status: "unsafe",
        reason:
          `Message ID is not selected and the TOON output has ${info.rowCount} ` +
          `messages while the state checkpoint recorded ${state.messageCount}. ` +
          "The last exported id cannot be verified.",
      };
    }
    messageCount = state.messageCount;
    lastMessageId = state.lastMessageId;
    lastMessageDate = state.lastMessageDate;
  }

  const firstRecord = dateSelected
    ? decodeToonRow(expectedFields, info.firstRow)
    : null;
  const firstDate =
    state.firstMessageDate ??
    (dateSelected ? recordDate(firstRecord) ?? undefined : undefined);

  if (!dateSelected && lastMessageDate === null) {
    warnings.push(
      "The last message date is unknown because Date is not selected.",
    );
  }

  return {
    ok: true,
    data: {
      messageCount,
      bytes: stats.size,
      tokens: state.tokens,
      firstDate,
      lastMessageId,
      lastMessageDate,
      warnings,
    },
  };
}

function inspectSqlite(
  outputPath: string,
  settings: ExportSettings,
  state: ExportStateRecord,
): Inspection {
  let db: Database.Database | undefined;
  try {
    db = new Database(outputPath, { readonly: true, fileMustExist: true });

    const integrity = (
      db.pragma("quick_check") as Array<{ quick_check: string }>
    ).map((row) => row.quick_check);
    if (integrity.length !== 1 || integrity[0] !== "ok") {
      return {
        ok: false,
        status: "unavailable",
        reason:
          "The SQLite output failed its integrity check: " +
          `${integrity.slice(0, 3).join("; ") || "no result"}.`,
      };
    }

    const version = db.pragma("user_version", { simple: true }) as number;
    if (version > OUTPUT_SCHEMA_VERSION) {
      return {
        ok: false,
        status: "unavailable",
        reason:
          `The SQLite output schema version ${version} is newer than supported ` +
          `version ${OUTPUT_SCHEMA_VERSION}.`,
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
            `The SQLite output is missing the ${required} ` +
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
          "The SQLite output is missing the messages column(s): " +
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
        reason: "The SQLite output has an invalid export_meta table.",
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
        reason: "The SQLite output has an invalid messages_fts index.",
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
          `The SQLite output contains ${duplicate.count} rows for message ` +
          `#${duplicate.id}. Extending it would leave duplicate messages.`,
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
        reason: "The SQLite output has an invalid message count.",
      };
    }
    if (
      lastMessageId !== null &&
      (!Number.isSafeInteger(lastMessageId) || lastMessageId < 0)
    ) {
      return {
        ok: false,
        status: "unavailable",
        reason: "The SQLite output has an invalid last message id.",
      };
    }

    const idSelected = settings.fields.includes("id");
    const dateSelected = settings.fields.includes("date");
    const warnings: string[] = [];

    let resolvedLastId: number | null;
    if (idSelected) {
      if (messageCount > 0 && lastMessageId === null) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            "The SQLite output contains messages without ids, so the incremental " +
            "start point cannot be determined safely.",
        };
      }
      resolvedLastId = lastMessageId;
      if (
        messageCount > state.messageCount ||
        (lastMessageId !== null &&
          state.lastMessageId !== null &&
          lastMessageId > state.lastMessageId)
      ) {
        warnings.push(
          `The SQLite output contains ${messageCount} messages while the state ` +
            `checkpoint recorded ${state.messageCount}. The database is used as ` +
            "the source of truth; token totals may be undercounted until the " +
            "next run.",
        );
      } else if (
        messageCount < state.messageCount ||
        (lastMessageId !== null &&
          state.lastMessageId !== null &&
          lastMessageId < state.lastMessageId)
      ) {
        warnings.push(
          `The SQLite output contains ${messageCount} messages while the state ` +
            `checkpoint recorded ${state.messageCount}. The database is used; ` +
            "missing messages will be fetched again.",
        );
      }
    } else {
      if (messageCount !== state.messageCount) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            `Message ID is not selected and the SQLite output has ${messageCount} ` +
            `messages while the state checkpoint recorded ${state.messageCount}. ` +
            "The last exported id cannot be verified.",
        };
      }
      if (messageCount > 0 && state.lastMessageId === null) {
        return {
          ok: false,
          status: "unsafe",
          reason:
            "Message ID is not selected and the state checkpoint has no last " +
            "message id, so appending could duplicate messages.",
        };
      }
      resolvedLastId = state.lastMessageId;
    }

    let lastMessageDate: string | null = null;
    if (dateSelected && resolvedLastId !== null) {
      const row = db
        .prepare("SELECT date FROM messages WHERE id = ? LIMIT 1")
        .get(resolvedLastId) as { date: string | null } | undefined;
      if (typeof row?.date === "string" && row.date) lastMessageDate = row.date;
    }
    if (
      lastMessageDate === null &&
      state.lastMessageId !== null &&
      state.lastMessageId === resolvedLastId
    ) {
      lastMessageDate = state.lastMessageDate;
    }

    const firstRow = db
      .prepare("SELECT MIN(date) AS firstDate FROM messages")
      .get() as { firstDate: string | null };
    const firstDate =
      state.firstMessageDate ??
      (typeof firstRow.firstDate === "string" && firstRow.firstDate
        ? firstRow.firstDate
        : undefined);

    if (!dateSelected && lastMessageDate === null) {
      warnings.push(
        "The last message date is unknown because Date is not selected.",
      );
    }

    return {
      ok: true,
      data: {
        messageCount,
        bytes: 0,
        tokens: state.tokens,
        firstDate,
        lastMessageId: resolvedLastId,
        lastMessageDate,
        warnings,
      },
    };
  } catch (error) {
    return {
      ok: false,
      status: "unavailable",
      reason: `The SQLite output cannot be read: ${errorMessage(error)}.`,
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
 * Finds the completed output that an incremental run would extend. The final
 * output itself is the source of truth for its last id and count where the
 * format makes that verifiable; the state row supplies totals and detects a
 * file that is behind its checkpoint.
 */
export async function findIncrementalPlan(
  settings: ExportSettings,
  outputPath: string,
  store?: StateStore,
): Promise<IncrementalLookup> {
  const output = relPath(outputPath);
  const baseFormat: IncrementalBase = {
    kind: settings.format,
    format: settings.format,
    outputPath: output,
  };

  if (!supportsIncremental(settings)) {
    const reason = settings.chunking.enabled
      ? "Incremental exports are not supported for chunked outputs. Run a full export without chunking first."
      : settings.compression !== "none"
        ? "Incremental exports are not supported for compressed outputs. Run a full export without compression first."
        : `Incremental exports are not supported for format ${settings.format}.`;
    return blocked("unavailable", reason, baseFormat);
  }

  const ownStore = store ? undefined : new StateStore();
  const activeStore = store ?? ownStore!;

  try {
    const requestedHash = hashSettings(settings);
    let state: ExportStateRecord | null = activeStore.getLatestCompletedExport({
      chatId: settings.group.id,
      outputPath: output,
      settingsHash: requestedHash,
      topicId: settings.topicId,
    });
    if (settings.limit !== undefined) {
      // --limit is a per-run fetch cap for incremental exports. Also look up
      // the same completed output without a limit so a run started with
      // --limit 1 can continue a full export that had no limit.
      const normalizedHash = hashSettings({ ...settings, limit: null });
      if (normalizedHash !== requestedHash) {
        const fallback = activeStore.getLatestCompletedExport({
          chatId: settings.group.id,
          outputPath: output,
          settingsHash: normalizedHash,
          topicId: settings.topicId,
        });
        if (fallback && isNewerExport(fallback, state)) state = fallback;
      }
    }
    if (!state) {
      return blocked(
        "unavailable",
        "No completed export was found for this output and settings. Run a full export first.",
        baseFormat,
      );
    }

    const base = stateBase(state, settings.format, output);
    if (!(await pathExists(output))) {
      return blocked(
        "unavailable",
        `The previous output file is missing: ${output}. Run a full export first.`,
        base,
      );
    }
    const stats = await stat(output);
    if (!stats.isFile()) {
      return blocked(
        "unavailable",
        `The previous output path is not a file: ${output}`,
        base,
      );
    }

    if (
      state.format !== settings.format ||
      state.compression !== settings.compression ||
      state.chunkingEnabled ||
      state.topicId !== settings.topicId
    ) {
      return blocked(
        "unavailable",
        "The completed export does not match the selected format, compression " +
          "or topic. Run a full export first.",
        base,
      );
    }

    let inspection: Inspection;
    try {
      switch (settings.format) {
        case "jsonl":
          inspection = await inspectJsonl(output, settings, state);
          break;
        case "toon":
          inspection = await inspectToon(output, settings, state);
          break;
        case "markdown":
          inspection = {
            ok: true,
            data: {
              messageCount: state.messageCount,
              bytes: stats.size,
              tokens: state.tokens,
              firstDate: state.firstMessageDate ?? undefined,
              lastMessageId: state.lastMessageId,
              lastMessageDate: state.lastMessageDate,
              warnings: [
                "Markdown has no machine-readable message ids; the state " +
                  "checkpoint is used without verifying the file's message contents.",
              ],
            },
          };
          break;
        case "sqlite":
          inspection = inspectSqlite(output, settings, state);
          if (inspection.ok) {
            inspection = {
              ok: true,
              data: { ...inspection.data, bytes: stats.size },
            };
          }
          break;
        case "plugin":
          return blocked(
            "unavailable",
            "Formatter plugin exports do not support incremental mode.",
            base,
          );
      }
    } catch (error) {
      return blocked(
        "unavailable",
        `The previous output cannot be read: ${errorMessage(error)}.`,
        base,
      );
    }

    if (!inspection.ok) {
      return blocked(
        inspection.status,
        inspection.reason,
        base,
        inspection.warnings ?? [],
      );
    }
    return availablePlan(base, inspection.data);
  } finally {
    ownStore?.close();
  }
}
