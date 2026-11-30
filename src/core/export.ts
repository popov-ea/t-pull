import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Api } from "teleproto";
import { ChunkedWriter } from "./chunk-writer.js";
import { pathExists } from "./config.js";
import { formatIsoDate, formatMessage, isGeneralTopicMessage } from "./format.js";
import {
  createFormatter,
  type Formatter,
  type FormatterContext,
} from "./formatters.js";
import {
  loadSqliteThreadSeeds,
  resumeMatchesSettings,
  type ResumePlan,
} from "./resume.js";
import { OUTPUT_SCHEMA_VERSION } from "./schema.js";
import {
  contentHashForMessage,
  hashFieldSet,
  hashSettings,
  StateStore,
  type ExportedMessage,
  type ExportProgressUpdate,
  type ExportStateRecord,
} from "./state.js";
import type { TelegramService } from "./telegram.js";
import { ThreadIndex } from "./threading.js";
import { createTokenCounter, type TokenCounter } from "./tokenizer.js";
import {
  DEFAULT_THREADING,
  type Compression,
  type ExportEvent,
  type ExportFormat,
  type ExportOutcome,
  type ExportProgress,
  type ExportSettings,
  type Field,
  type PartialKind,
  type ThreadingMode,
} from "./types.js";

export class ExportFailure extends Error {
  constructor(
    message: string,
    readonly partialPath?: string,
    readonly progress?: ExportProgress,
    readonly partialKind?: PartialKind,
  ) {
    super(message);
    this.name = "ExportFailure";
  }
}

// State is updated in batches: at every N messages and at terminal transitions.
// This keeps the database durable across a kill without a write per message.
const STATE_CHECKPOINT_INTERVAL = 100;

export interface ExportRuntime {
  /** Continue an unfinished single-file JSONL or SQLite export. */
  resume?: ResumePlan;
}

interface ExportSidecar {
  schema_version: number;
  export_id: string;
  chat_id: string;
  chat_title: string;
  topic_id: number | null;
  format: ExportFormat;
  threading: ThreadingMode;
  compression: Compression;
  fields: Field[];
  field_set_hash: string;
  settings_hash: string;
  created_at: string;
  finished_at: string;
  status: "complete" | "cancelled" | "failed";
  message_count: number;
  last_message_id: number | null;
  last_message_date: string | null;
  chunk_manifest_path: null;
  bytes: number;
  tokens: number;
  tokenizer: {
    profile: string;
    name: string;
    accuracy: string;
  } | null;
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export async function runExport(
  service: TelegramService,
  settings: ExportSettings,
  signal: AbortSignal,
  onEvent: (event: ExportEvent) => void,
  runtime?: ExportRuntime,
): Promise<ExportOutcome> {
  const output = resolve(settings.output);
  const chunked = settings.chunking.enabled && settings.format !== "sqlite";
  const threading = settings.threading ?? DEFAULT_THREADING;
  const effectiveSettings: ExportSettings =
    threading === settings.threading ? settings : { ...settings, threading };
  const partial = `${output}.partial`;
  const partialKind: PartialKind = chunked ? "directory" : "file";
  const resume = runtime?.resume;
  if (
    resume &&
    (!resumeMatchesSettings(resume, settings) ||
      chunked ||
      resume.status !== "available")
  ) {
    throw new ExportFailure(
      "Only an unfinished single-file JSONL or SQLite export can be resumed " +
        "with these settings.",
    );
  }
  if (
    resume &&
    (resolve(resume.outputPath) !== output ||
      resolve(resume.partialPath) !== partial)
  ) {
    throw new ExportFailure(
      "The unfinished export does not match the selected output path.",
    );
  }

  const resuming = resume !== undefined;
  const exportId = resume?.exportId ?? randomUUID();
  const baseBytes = resume?.bytes ?? 0;
  const baseTokens = resume?.tokens ?? 0;
  const resumeAfterId = resume?.lastMessageId ?? undefined;
  // A resumed file without a derivable first date must not claim the first
  // resumed message as the start of the whole export.
  const canDeriveFirstDate =
    !resume || resume.messageCount === 0 || resume.firstDate !== undefined;
  let writer: Formatter | undefined;
  let stateStore: StateStore | undefined;
  let stateRecord: ExportStateRecord | undefined;
  let stateTerminal = false;
  let pendingMessages: ExportedMessage[] = [];
  let counter: TokenCounter | undefined;
  let written = resume?.messageCount ?? 0;
  let bytes = baseBytes;
  let tokens = baseTokens;
  let chunks = 0;
  let firstDate = resume?.firstDate;
  let lastDate = resume?.lastMessageDate ?? undefined;
  let lastMessageId = resume?.lastMessageId ?? undefined;
  let lastText: string | undefined;
  let lastSender: string | undefined;
  let lastEmit = 0;
  const started = Date.now();

  const progress = (): ExportProgress => ({
    written,
    total: settings.estimatedTotal,
    bytes,
    tokens,
    chunks: chunked ? chunks : undefined,
    elapsedMs: Date.now() - started,
    firstDate,
    lastDate,
    lastText,
    lastSender,
  });

  const emitProgress = (force = false): void => {
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    onEvent({ type: "progress", progress: progress() });
  };

  const cancelled = (): ExportOutcome => ({
    status: "cancelled",
    partialPath: partial,
    partialKind,
    progress: progress(),
  });

  const progressUpdate = (): ExportProgressUpdate => ({
    lastMessageId: lastMessageId ?? null,
    lastMessageDate: lastDate ?? null,
    messageCount: written,
    bytes,
    tokens,
  });

  const persistMessages = (): void => {
    if (!stateStore || !stateRecord || pendingMessages.length === 0) return;
    stateStore.recordMessages(
      settings.group.id,
      pendingMessages,
      new Date().toISOString(),
    );
    pendingMessages = [];
  };

  const checkpoint = async (): Promise<void> => {
    if (writer?.checkpoint) await writer.checkpoint();
    if (!stateStore || !stateRecord) return;
    persistMessages();
    stateStore.recordProgress(stateRecord.exportId, progressUpdate());
  };

  const sidecarMeta = (
    status: ExportSidecar["status"],
    finishedAt: string,
    error?: string,
  ): ExportSidecar => {
    if (!stateRecord) throw new Error("The export state record is not available.");
    return {
      schema_version: OUTPUT_SCHEMA_VERSION,
      export_id: stateRecord.exportId,
      chat_id: stateRecord.chatId,
      chat_title: stateRecord.chatTitle,
      topic_id: stateRecord.topicId,
      format: stateRecord.format,
      threading: stateRecord.threading,
      compression: stateRecord.compression,
      fields: [...effectiveSettings.fields],
      field_set_hash: stateRecord.fieldSetHash,
      settings_hash: stateRecord.settingsHash,
      created_at: stateRecord.startedAt,
      finished_at: finishedAt,
      status,
      message_count: written,
      last_message_id: lastMessageId ?? null,
      last_message_date: lastDate ?? null,
      chunk_manifest_path: null,
      bytes,
      tokens,
      tokenizer: counter
        ? {
            profile: counter.profile,
            name: counter.tokenizer,
            accuracy: counter.accuracy,
          }
        : null,
      ...(error === undefined ? {} : { error }),
    };
  };

  const writeOutputSidecar = async (
    status: ExportSidecar["status"],
    finishedAt: string,
    error?: string,
  ): Promise<void> => {
    if (chunked || settings.format === "sqlite" || !stateRecord) return;
    await writeJsonAtomically(
      `${output}.meta.json`,
      sidecarMeta(status, finishedAt, error),
    );
  };

  const writeTerminalSidecar = async (
    status: "cancelled" | "failed",
    error?: string,
  ): Promise<void> => {
    try {
      await writeOutputSidecar(status, new Date().toISOString(), error);
    } catch {
      // The central state database is the source of truth. A failed sidecar
      // write must not hide the partial output or turn a cancel into an error.
    }
  };

  const finishCancelled = async (): Promise<ExportOutcome> => {
    if (writer) {
      try {
        await writer.abort();
        bytes = baseBytes + writer.bytes;
        tokens = baseTokens + writer.tokens;
        chunks = writer.chunks ?? 0;
      } catch {
        // Keep the partial output as-is.
      }
      writer = undefined;
    }
    emitProgress(true);

    if (!stateTerminal) {
      stateTerminal = true;
      if (stateStore && stateRecord) {
        try {
          persistMessages();
          stateStore.cancelExport(stateRecord.exportId, progressUpdate());
        } catch {
          // Leave the row running so listIncompleteExports() still finds it.
        }
      }
      await writeTerminalSidecar("cancelled");
    }

    return cancelled();
  };

  const failState = (message: string): void => {
    if (stateTerminal) return;
    stateTerminal = true;
    if (!stateStore || !stateRecord) return;
    try {
      persistMessages();
      stateStore.failExport(stateRecord.exportId, message, progressUpdate());
    } catch {
      // Leave the row running so listIncompleteExports() still finds it.
    }
  };

  try {
    onEvent({ type: "phase", phase: "preparing" });
    await mkdir(dirname(output), { recursive: true });

    if (resuming) {
      if (await pathExists(output)) {
        throw new ExportFailure(
          `Output already exists: ${output}. The unfinished export can no longer be resumed.`,
        );
      }
    } else if (!settings.overwrite && (await pathExists(output))) {
      throw new ExportFailure(`Output already exists: ${output}`);
    }

    counter = await createTokenCounter(settings.chunking.tokenProfile);

    if (chunked) {
      if (await pathExists(partial)) {
        throw new ExportFailure(
          `A partial export already exists: ${partial}. Delete it before starting again.`,
        );
      }
      writer = new ChunkedWriter(effectiveSettings, partial, counter);
    } else if (resuming) {
      let partialSize: number;
      try {
        partialSize = (await stat(partial)).size;
      } catch {
        throw new ExportFailure(
          `The partial export is missing: ${partial}. The unfinished export can no longer be resumed.`,
        );
      }
      if (resume && partialSize !== resume.bytes) {
        throw new ExportFailure(
          `The partial export changed after the resume check: ${partial}. ` +
            "Go back and check for an unfinished export again.",
        );
      }
      writer = createFormatter(effectiveSettings, partial, counter);
    } else {
      const leftovers = [`${partial}`, `${partial}.raw`, `${partial}.rows`];
      for (const path of leftovers) {
        if (await pathExists(path)) {
          throw new ExportFailure(
            `A partial export already exists: ${path}. Delete it before starting again.`,
          );
        }
      }
      writer = createFormatter(effectiveSettings, partial, counter);
    }

    try {
      stateStore = new StateStore();
      if (resume) {
        stateRecord = stateStore.getExport(resume.exportId) ?? undefined;
        if (!stateRecord || stateRecord.status !== "running") {
          throw new Error(
            `The unfinished export state is no longer running: ${resume.exportId}`,
          );
        }
      } else {
        stateRecord = stateStore.createExport({
          exportId,
          chatId: settings.group.id,
          chatTitle: settings.group.title,
          topicId: settings.topicId,
          outputPath: output,
          format: settings.format,
          threading,
          compression: settings.compression,
          chunkingEnabled: chunked,
          fieldSetHash: hashFieldSet(effectiveSettings.fields),
          settingsHash: hashSettings(effectiveSettings),
          schemaVersion: OUTPUT_SCHEMA_VERSION,
        });
      }
    } catch (error) {
      stateStore?.close();
      stateStore = undefined;
      stateRecord = undefined;
      throw new Error(
        `Could not initialize the export state database: ${errorMessage(error)}`,
      );
    }

    const context: FormatterContext = {
      settings: effectiveSettings,
      outputPath: partial,
      counter,
      exportId: stateRecord.exportId,
      resume: resuming,
      baseTokens: resume?.tokens ?? 0,
      baseMessageCount: resume?.messageCount ?? 0,
    };

    await writer.init(context);
    onEvent({ type: "phase", phase: "exporting" });

    const selected = new Set(settings.fields);
    const threads =
      threading === "flat"
        ? undefined
        : new ThreadIndex({ previews: settings.format === "markdown" });
    if (threads && resume?.kind === "sqlite") {
      threads.seed(loadSqliteThreadSeeds(resume));
    }
    const since = settings.since ? Date.parse(`${settings.since}T00:00:00Z`) / 1000 : undefined;
    const until = settings.until ? Date.parse(`${settings.until}T23:59:59Z`) / 1000 : undefined;
    const replyTo = settings.topicId === 1 ? undefined : (settings.topicId ?? undefined);

    for await (const raw of service.client.iterMessages(settings.group.dialog.inputEntity, {
      reverse: true,
      replyTo,
      ...(resumeAfterId !== undefined ? { minId: resumeAfterId } : {}),
    })) {
      if (signal.aborted) {
        return await finishCancelled();
      }
      if (!(raw instanceof Api.Message)) continue;
      // The real client honors minId, but mock/older iterators may not. Never
      // write a message at or below the retained resume point.
      if (resumeAfterId !== undefined && raw.id <= resumeAfterId) continue;
      const text = raw.message;
      if (!text?.trim()) continue;
      if (settings.topicId === 1 && !isGeneralTopicMessage(raw)) continue;
      if (since !== undefined && raw.date < since) continue;
      if (until !== undefined && raw.date > until) continue;
      if (settings.limit !== undefined && written >= settings.limit) break;

      const thread = threads?.resolve(raw);
      const record = formatMessage(raw, selected, thread);
      await writer.onBatch([{ message: raw, record, thread }]);
      bytes = baseBytes + writer.bytes;
      tokens = baseTokens + writer.tokens;
      chunks = writer.chunks ?? 0;

      written += 1;
      const iso = formatIsoDate(raw.date);
      if (canDeriveFirstDate && (!firstDate || iso < firstDate)) firstDate = iso;
      if (!lastDate || iso > lastDate) lastDate = iso;
      lastMessageId = raw.id;
      lastText = text;
      lastSender = typeof record.sender_name === "string" ? record.sender_name : undefined;
      pendingMessages.push({
        id: raw.id,
        contentHash: contentHashForMessage(raw),
      });

      if (written % STATE_CHECKPOINT_INTERVAL === 0) {
        await checkpoint();
        emitProgress(true);
      } else {
        emitProgress();
      }
    }

    if (signal.aborted) {
      return await finishCancelled();
    }

    onEvent({ type: "phase", phase: "finalizing" });
    emitProgress(true);
    await checkpoint();
    await writer.finalize();
    bytes = baseBytes + writer.bytes;
    tokens = baseTokens + writer.tokens;
    chunks = writer.chunks ?? 0;
    writer = undefined;

    if (chunked) {
      if (settings.overwrite) {
        await rm(output, { recursive: true, force: true });
      }
      await rename(partial, output);
    } else {
      if (settings.overwrite) {
        await rename(partial, output);
      } else {
        try {
          await link(partial, output);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
          await copyFile(partial, output, constants.COPYFILE_EXCL);
        }
        await unlink(partial);
      }
      const finalStat = await stat(output);
      bytes = finalStat.size;
    }

    if (stateStore && stateRecord) {
      persistMessages();
      try {
        stateStore.completeExport(stateRecord.exportId, {
          chunkManifestPath: chunked ? join(output, "manifest.json") : null,
          messageCount: written,
          bytes,
          tokens,
          lastMessageId: lastMessageId ?? null,
          lastMessageDate: lastDate ?? null,
        });
      } catch (error) {
        throw new Error(
          `Could not record export completion in the state database: ${errorMessage(error)}`,
        );
      }
      stateTerminal = true;
    }

    // A sidecar that cannot be written after the central state is complete is
    // reported as an error, but the output file and its state row stay intact.
    try {
      await writeOutputSidecar("complete", new Date().toISOString());
    } catch (error) {
      throw new ExportFailure(
        `The export finished, but its metadata file could not be written: ${errorMessage(error)}`,
        undefined,
        progress(),
      );
    }

    return {
      status: "done",
      result: {
        count: written,
        firstDate,
        lastDate,
        bytes,
        tokens,
        chunks: chunked ? chunks : undefined,
        durationMs: Date.now() - started,
        path: output,
      },
    };
  } catch (error) {
    if (writer) {
      try {
        await writer.abort();
        bytes = baseBytes + writer.bytes;
        tokens = baseTokens + writer.tokens;
        chunks = writer.chunks ?? 0;
      } catch {
        // Keep the partial output as-is.
      }
      writer = undefined;
    }
    if (signal.aborted) {
      return await finishCancelled();
    }

    const message = errorMessage(error);
    if (!stateTerminal) {
      failState(message);
      await writeTerminalSidecar("failed", message);
    }

    if (error instanceof ExportFailure) throw error;
    throw new ExportFailure(
      message,
      (await pathExists(partial)) ? partial : undefined,
      progress(),
      (await pathExists(partial)) ? partialKind : undefined,
    );
  } finally {
    try {
      stateStore?.close();
    } catch {
      // A close failure must not invalidate a completed output.
    }
  }
}
