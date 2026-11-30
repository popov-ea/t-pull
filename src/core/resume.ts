import { createReadStream } from "node:fs";
import { open, readFile, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathExists } from "./config.js";
import {
  hashSettings,
  StateStore,
  type ExportStateRecord,
} from "./state.js";
import type { ExportSettings, OutputRecord } from "./types.js";

// Resume is deliberately limited to the single-file JSONL output. Chunked,
// compressed and SQLite outputs have different completion semantics and are
// out of scope until they can be made crash-safe without rewriting content.
export function supportsJsonlResume(settings: ExportSettings): boolean {
  return (
    settings.format === "jsonl" &&
    settings.compression === "none" &&
    !settings.chunking.enabled
  );
}

export interface JsonlResumeBase {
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

  const stream = createReadStream(path);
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

function blocked(
  status: JsonlResumeBlocked["status"],
  reason: string,
  base: Omit<JsonlResumeBase, "warnings" | "available">,
  warnings: string[] = [],
): JsonlResumeBlocked {
  return { ...base, available: false, status, reason, warnings };
}

function stateBase(
  state: ExportStateRecord,
  partialPath: string,
  outputPath: string,
): Omit<JsonlResumeBase, "warnings" | "available"> {
  return {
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

/**
 * Abandons the running state row and removes the single-file JSONL leftovers
 * for the same output path. The final output file is never deleted.
 */
export async function discardJsonlResume(
  plan: JsonlResumeLookup,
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
