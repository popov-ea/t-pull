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
import { fetchMessagesFast, FAST_MODE_WARNING } from "./fast.js";
import { formatIsoDate, formatMessage, isGeneralTopicMessage } from "./format.js";
import {
  createFormatter,
  type Formatter,
  type FormatterContext,
} from "./formatters.js";
import {
  supportsIncremental,
  type IncrementalPlan,
} from "./incremental.js";
import {
  MediaDownloader,
  isMediaEnabled,
  resolveMediaDir,
  withMediaFields,
  type MediaInfo,
} from "./media.js";
import {
  isRedactionEnabled,
  loadRedactor,
  type RedactionProvenance,
  type Redactor,
} from "./redaction.js";
import {
  loadFormatterPlugin,
  pluginProvenance,
  type LoadedFormatterPlugin,
  type PluginSettings,
} from "./plugins.js";
import {
  loadJsonlThreadSeedsFromPath,
  loadSqliteThreadSeeds,
  loadSqliteThreadSeedsFromPath,
  loadToonThreadSeedsFromPath,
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
  ALL_FIELDS,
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
import type { PresetName } from "./presets.js";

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
  /**
   * Extend a finished single-file output. Mutually exclusive with resume.
   * The plan is produced by findIncrementalPlan().
   */
  incremental?: IncrementalPlan;
  /**
   * Provenance of the profile that supplied defaults for this run. It is
   * recorded in state, sidecars and manifests, but never in data rows and
   * never in hashSettings().
   */
  profile?: { name: string; hash: string };
  /**
   * Prepared redactor. The CLI and TUI may pass one so the map is created
   * before connecting to Telegram; otherwise runExport loads it itself.
   */
  redactor?: Redactor;
  /**
   * Prepared media downloader. The CLI and TUI normally let runExport create
   * one from settings, after the output path is known; tests may inject one.
   */
  media?: MediaDownloader;
  /**
   * Validated formatter plugin. The CLI preloads it before connecting; direct
   * callers may omit it and runExport loads settings.plugin itself.
   */
  plugin?: LoadedFormatterPlugin;
  /**
   * Optional fast fetch strategy: an MTProto takeout session where possible
   * and bounded parallel range requests. It changes only how messages are
   * fetched; the output is identical. Full text exports only: resume,
   * incremental mode and media are rejected. It is not part of
   * hashSettings().
   */
  fast?: boolean;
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
  mode: "full" | "incremental";
  profile: { name: string; hash: string } | null;
  /** Present only when a structured extraction preset was selected. */
  preset?: { name: PresetName; rules_hash: string } | null;
  preset_schema_version?: 1;
  /** Present only for formatter plugin runs. Options are never stored. */
  plugin: {
    name: string;
    module: string;
    api_version: 1;
    options_hash: string;
    module_hash?: string;
  } | null;
  redaction: {
    mode: string;
    ids: string;
    map_hash: string | null;
  } | null;
  media: {
    mode: string;
    dir: string;
    files: number;
    bytes: number;
  } | null;
  created_at: string;
  finished_at: string;
  status: "complete" | "cancelled" | "failed";
  message_count: number;
  first_date: string | null;
  last_message_id: number | null;
  last_message_date: string | null;
  added: number;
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

/**
 * Resolves the formatter plugin for a run. A preloaded plugin is used as-is
 * after a strict compatibility check; otherwise the module is loaded here,
 * before any output or state is written. Only hashes are compared and logged.
 */
async function prepareFormatterPlugin(
  settings: PluginSettings | undefined,
  loaded: LoadedFormatterPlugin | undefined,
): Promise<LoadedFormatterPlugin | undefined> {
  if (!settings) return undefined;
  if (settings.apiVersion !== 1) {
    throw new ExportFailure(
      `Formatter plugin "${settings.name}" requires API version 1, but the ` +
        `settings declare version ${String(settings.apiVersion)}.`,
    );
  }

  let plugin = loaded;
  if (!plugin) {
    try {
      plugin = await loadFormatterPlugin({
        module: settings.module,
        options: settings.options,
      });
    } catch (error) {
      throw new ExportFailure(
        `Could not load the formatter plugin: ${errorMessage(error)}`,
      );
    }
  }

  const actual = plugin.settings;
  const hashMismatch =
    settings.moduleHash !== undefined &&
    settings.moduleHash !== actual.moduleHash;
  if (
    actual.name !== settings.name ||
    actual.module !== settings.module ||
    actual.apiVersion !== settings.apiVersion ||
    actual.optionsHash !== settings.optionsHash ||
    hashMismatch
  ) {
    throw new ExportFailure(
      `The loaded formatter plugin "${actual.name}" does not match the ` +
        "export settings (name, module, API version, options or module hash).",
    );
  }
  return plugin;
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
  // A formatter plugin owns the output writer. It is a single-file,
  // uncompressed text export: the plugin defines the format, receives all
  // fields with nested threading, and chunking/resume/incremental are invalid.
  if (settings.plugin) {
    if (settings.preset) {
      throw new ExportFailure(
        "A formatter plugin cannot be combined with a structured preset.",
      );
    }
    if (settings.chunking.enabled) {
      throw new ExportFailure(
        "Formatter plugin exports are single-file and cannot be chunked.",
      );
    }
    if (settings.compression !== "none") {
      throw new ExportFailure(
        "Formatter plugin exports are not compressed: use compression none.",
      );
    }
    if (runtime?.resume) {
      throw new ExportFailure(
        "Formatter plugin exports do not support resume. Delete the partial " +
          "output or start a new export with --restart.",
      );
    }
    if (runtime?.incremental) {
      throw new ExportFailure(
        "Formatter plugin exports do not support incremental mode.",
      );
    }
    settings = {
      ...settings,
      format: "plugin",
      fields: [...ALL_FIELDS],
      threading: "nested",
      compression: "none",
      chunking: { ...settings.chunking, enabled: false },
    };
  } else if (runtime?.plugin) {
    throw new ExportFailure(
      "A formatter plugin was provided but the export settings do not select one.",
    );
  }
  const loadedPlugin = await prepareFormatterPlugin(
    settings.plugin,
    runtime?.plugin,
  );
  if (settings.preset) {
    if (settings.chunking.enabled) {
      throw new ExportFailure(
        "Preset exports are single-file JSONL and cannot be chunked.",
      );
    }
    if (runtime?.resume) {
      throw new ExportFailure(
        "Preset exports do not support resume. Delete the partial output or " +
          "start a new export with --restart.",
      );
    }
    if (runtime?.incremental) {
      throw new ExportFailure(
        "Preset exports do not support incremental mode.",
      );
    }
    // The preset engine needs all fields for ids, dates and senders and the
    // nested thread root. Direct callers get the same normalized settings as
    // the CLI; non-preset exports are untouched.
    settings = {
      ...settings,
      format: "jsonl",
      fields: [...ALL_FIELDS],
      threading: "nested",
      chunking: { ...settings.chunking, enabled: false },
    };
  }
  const preset = settings.preset;
  const chunked = settings.chunking.enabled && settings.format !== "sqlite";
  const threading = settings.threading ?? DEFAULT_THREADING;
  const effectiveSettings: ExportSettings =
    threading === settings.threading ? settings : { ...settings, threading };
  const partial = `${output}.partial`;
  const partialKind: PartialKind = chunked ? "directory" : "file";
  const resume = runtime?.resume;
  const incremental = runtime?.incremental;
  const fast = runtime?.fast === true;
  if (fast && (resume || incremental)) {
    throw new ExportFailure(
      "Fast mode is a full export only: it cannot be combined with resume or " +
        "incremental mode. Start a new full export or run without --fast.",
    );
  }
  const runProfile = runtime?.profile;
  const redactionSettings = effectiveSettings.redaction;
  const redactionEnabled = isRedactionEnabled(redactionSettings);
  let redactor: Redactor | undefined = runtime?.redactor;
  let redactionProvenance: RedactionProvenance | null = null;
  const mediaSettings = effectiveSettings.media;
  const mediaEnabled = isMediaEnabled(mediaSettings);
  if (fast && mediaEnabled) {
    throw new ExportFailure(
      "Fast mode is text-only: media downloads are not takeout-aware. " +
        "Disable media (--media none) or run without --fast.",
    );
  }
  let mediaDownloader: MediaDownloader | undefined = runtime?.media;
  const requestedSettingsHash = hashSettings(effectiveSettings);
  // For incremental runs the per-run --limit is a fetch cap, not part of the
  // output identity. The limit-free hash lets a run started with --limit 1 find
  // a full export that had no limit, and keeps later runs discoverable.
  const incrementalIdentityHash = hashSettings({
    ...effectiveSettings,
    limit: null,
  });
  if (resume && incremental) {
    throw new ExportFailure(
      "An export cannot be resumed and extended incrementally at the same time.",
    );
  }
  if (runtime?.redactor !== undefined) {
    if (!redactionEnabled) {
      throw new ExportFailure(
        "A redactor was provided but redaction is not enabled in the export settings.",
      );
    }
    const provenance = runtime.redactor.provenance();
    if (
      provenance.mode !== redactionSettings?.mode ||
      provenance.ids !== redactionSettings?.ids
    ) {
      throw new ExportFailure(
        "The prepared redactor does not match the export redaction settings.",
      );
    }
  }
  if (runtime?.media !== undefined) {
    if (!mediaEnabled || !mediaSettings) {
      throw new ExportFailure(
        "A media downloader was provided but media is not enabled in the export settings.",
      );
    }
    const expectedDir = resolveMediaDir(mediaSettings, output);
    const prepared = runtime.media.settings;
    if (
      prepared.mode !== mediaSettings.mode ||
      prepared.maxBytes !== mediaSettings.maxBytes ||
      resolve(expectedDir) !== resolve(runtime.media.dir) ||
      prepared.types.length !== mediaSettings.types.length ||
      prepared.types.some((type) => !mediaSettings.types.includes(type))
    ) {
      throw new ExportFailure(
        "The prepared media downloader does not match the export media settings.",
      );
    }
  }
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
  if (incremental) {
    if (
      !supportsIncremental(settings) ||
      settings.chunking.enabled ||
      settings.compression !== "none"
    ) {
      throw new ExportFailure(
        "Incremental exports support only uncompressed single-file outputs " +
          "with chunking disabled.",
      );
    }
    if (incremental.status !== "available" || !incremental.available) {
      throw new ExportFailure(
        "The incremental export plan is not available.",
      );
    }
    if (
      resolve(incremental.outputPath) !== output ||
      incremental.format !== settings.format
    ) {
      throw new ExportFailure(
        "The incremental export does not match the selected output path or format.",
      );
    }
    if (
      incremental.state.chatId !== settings.group.id ||
      incremental.state.topicId !== settings.topicId ||
      (incremental.state.settingsHash !== requestedSettingsHash &&
        incremental.state.settingsHash !== incrementalIdentityHash)
    ) {
      throw new ExportFailure(
        "The incremental export does not match the selected chat, topic or settings.",
      );
    }
    if (!(await pathExists(output))) {
      throw new ExportFailure(
        `The previous output is missing: ${output}. Run a full export first.`,
      );
    }
  }

  const resuming = resume !== undefined;
  const incrementalMode = incremental !== undefined;
  const exportId = resume?.exportId ?? randomUUID();
  const baseMessageCount =
    incremental?.messageCount ?? resume?.messageCount ?? 0;
  const baseBytes = incremental?.bytes ?? resume?.bytes ?? 0;
  const baseTokens = incremental?.tokens ?? resume?.tokens ?? 0;
  const resumeAfterId = incremental
    ? incremental.lastMessageId ?? undefined
    : resume?.lastMessageId ?? undefined;
  // A resumed or extended output without a derivable first date must not
  // claim the first new message as the start of the whole export.
  const canDeriveFirstDate = incrementalMode
    ? incremental!.messageCount === 0 || incremental!.firstDate !== undefined
    : !resume || resume.messageCount === 0 || resume.firstDate !== undefined;
  let writer: Formatter | undefined;
  let fastMessages: Api.Message[] | undefined;
  let stateStore: StateStore | undefined;
  let stateRecord: ExportStateRecord | undefined;
  let stateTerminal = false;
  let pendingMessages: ExportedMessage[] = [];
  let counter: TokenCounter | undefined;
  let written = baseMessageCount;
  let added = 0;
  let bytes = baseBytes;
  let tokens = baseTokens;
  let chunks = 0;
  let firstDate = incremental?.firstDate ?? resume?.firstDate;
  let lastDate =
    incremental?.lastMessageDate ?? resume?.lastMessageDate ?? undefined;
  let lastMessageId =
    incremental?.lastMessageId ?? resume?.lastMessageId ?? undefined;
  const skippedEdits: number[] = [];
  const runWarnings: string[] = [];
  let lastText: string | undefined;
  let lastSender: string | undefined;
  let lastEmit = 0;
  const started = Date.now();

  const progress = (): ExportProgress => ({
    written,
    total: incrementalMode ? undefined : settings.estimatedTotal,
    bytes,
    tokens,
    chunks: chunked ? chunks : undefined,
    ...(mediaEnabled
      ? {
          mediaFiles: mediaDownloader?.stats().files ?? 0,
          mediaBytes: mediaDownloader?.stats().bytes ?? 0,
        }
      : {}),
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
    partialPath:
      incrementalMode &&
      (settings.format === "jsonl" || settings.format === "sqlite")
        ? output
        : partial,
    partialKind,
    progress: progress(),
  });

  const progressUpdate = (): ExportProgressUpdate => ({
    firstMessageDate: firstDate ?? null,
    lastMessageId: lastMessageId ?? null,
    lastMessageDate: lastDate ?? null,
    messageCount: written,
    bytes,
    tokens,
    ...(mediaEnabled && mediaDownloader
      ? {
          mediaFiles: mediaDownloader.stats().files,
          mediaBytes: mediaDownloader.stats().bytes,
        }
      : {}),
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
    // A checkpoint is only durable when the media index is durable too.
    if (mediaDownloader) await mediaDownloader.flushIndex();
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
      mode: incrementalMode ? "incremental" : "full",
      profile: runProfile
        ? { name: runProfile.name, hash: runProfile.hash }
        : null,
      ...(preset
        ? {
            preset: {
              name: preset.name,
              rules_hash: preset.rulesHash,
            },
            preset_schema_version: 1 as const,
          }
        : {}),
      plugin: loadedPlugin ? pluginProvenance(loadedPlugin.settings) : null,
      redaction: redactionProvenance
        ? {
            mode: redactionProvenance.mode,
            ids: redactionProvenance.ids,
            map_hash: redactionProvenance.mapHash,
          }
        : null,
      media:
        mediaEnabled && mediaDownloader
          ? mediaDownloader.provenance()
          : null,
      created_at: stateRecord.startedAt,
      finished_at: finishedAt,
      status,
      message_count: written,
      first_date: firstDate ?? null,
      last_message_id: lastMessageId ?? null,
      last_message_date: lastDate ?? null,
      added: incrementalMode ? added : written,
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
    // An incremental run appends to a valid finished output. Replacing its
    // sidecar with a cancelled/failed status would misdescribe the document
    // that is still there, so the previous sidecar stays untouched.
    if (incrementalMode) return;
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
        tokens = baseTokens + writer.tokens;
        if (incrementalMode) {
          try {
            bytes = (await stat(output)).size;
          } catch {
            bytes = baseBytes + writer.bytes;
          }
        } else {
          bytes = baseBytes + writer.bytes;
        }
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

    // Best-effort: a cancelled export still keeps every mapping it discovered.
    if (redactor) await redactor.save().catch(() => undefined);
    // Best-effort: a cancellation must not be masked by an index write error.
    if (mediaDownloader) await mediaDownloader.flushIndex().catch(() => undefined);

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
    if (redactionEnabled && !redactor) {
      try {
        redactor = await loadRedactor(redactionSettings!);
      } catch (error) {
        throw new ExportFailure(
          `Could not prepare redaction: ${errorMessage(error)}`,
        );
      }
    }
    redactionProvenance = redactionEnabled
      ? redactor?.provenance() ?? null
      : null;
    if (mediaEnabled && mediaSettings) {
      if (!mediaDownloader) {
        mediaDownloader = new MediaDownloader({
          client: service.client,
          settings: mediaSettings,
          dir: resolveMediaDir(mediaSettings, output),
          output,
        });
      }
      try {
        // Media setup happens before any output byte is written. A bad media
        // directory therefore fails the export as a configuration error.
        await mediaDownloader.init();
      } catch (error) {
        throw new ExportFailure(
          `Could not prepare the media directory: ${errorMessage(error)}`,
        );
      }
    }
    await mkdir(dirname(output), { recursive: true });

    if (resuming) {
      if (await pathExists(output)) {
        throw new ExportFailure(
          `Output already exists: ${output}. The unfinished export can no longer be resumed.`,
        );
      }
    } else if (incrementalMode) {
      if (!(await pathExists(output))) {
        throw new ExportFailure(
          `The previous output is missing: ${output}. Run a full export first.`,
        );
      }
    } else if (!settings.overwrite && (await pathExists(output))) {
      throw new ExportFailure(`Output already exists: ${output}`);
    }

    counter = await createTokenCounter(settings.chunking.tokenProfile);

    // Fast mode fetches and buffers everything before the writer and the state
    // row exist. A takeout/flood/fetch failure therefore leaves no partial
    // output and no zombie state row behind. Iteration below still applies
    // every range, topic, limit, redaction, media (rejected earlier),
    // threading, formatter, checkpoint and totals rule.
    if (fast) {
      onEvent({ type: "warning", message: FAST_MODE_WARNING });
      onEvent({ type: "phase", phase: "fetching" });
      try {
        fastMessages = await fetchMessagesFast(
          service.client,
          effectiveSettings,
          signal,
          {
            onWarning: (message) => {
              onEvent({ type: "warning", message });
            },
          },
        );
      } catch (error) {
        if (signal.aborted) return await finishCancelled();
        throw error;
      }
    }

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
      writer = createFormatter(effectiveSettings, partial, counter, loadedPlugin);
    } else if (incrementalMode) {
      // A killed incremental run may have left only staging files. Their rows
      // are always re-fetched, so they are discarded instead of blocking the
      // new run.
      for (const path of [`${partial}`, `${partial}.raw`, `${partial}.rows`]) {
        await rm(path, { force: true, recursive: true });
      }
      writer = createFormatter(effectiveSettings, partial, counter, loadedPlugin);
    } else {
      const leftovers = [`${partial}`, `${partial}.raw`, `${partial}.rows`];
      for (const path of leftovers) {
        if (await pathExists(path)) {
          throw new ExportFailure(
            `A partial export already exists: ${path}. Delete it before starting again.`,
          );
        }
      }
      writer = createFormatter(effectiveSettings, partial, counter, loadedPlugin);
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
        if (incrementalMode) {
          // A killed incremental run leaves its own running row behind. Its
          // staging is re-fetched, so abandoning the row is safe. Completed
          // rows are never touched and stay as bases for later runs.
          for (const row of stateStore.listIncompleteExports()) {
            if (
              row.mode === "incremental" &&
              row.chatId === settings.group.id &&
              resolve(row.outputPath) === output &&
              (row.settingsHash === requestedSettingsHash ||
                row.settingsHash === incrementalIdentityHash)
            ) {
              stateStore.abandonExport(row.exportId);
            }
          }
        }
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
          settingsHash: incrementalMode
            ? incrementalIdentityHash
            : requestedSettingsHash,
          mode: incrementalMode ? "incremental" : "full",
          profileName: runProfile?.name ?? null,
          profileHash: runProfile?.hash ?? null,
          redaction: redactionProvenance?.mode ?? "none",
          redactIds: redactionProvenance?.ids ?? "none",
          redactionsHash: redactionProvenance?.mapHash ?? null,
          mediaMode: mediaEnabled ? mediaSettings!.mode : "none",
          mediaFiles: 0,
          mediaBytes: 0,
          preset: preset?.name ?? "none",
          presetRulesHash: preset?.rulesHash ?? null,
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
      profile: runProfile
        ? { name: runProfile.name, hash: runProfile.hash }
        : undefined,
      redaction: redactionProvenance ?? undefined,
      ...(mediaEnabled && mediaSettings && mediaDownloader
        ? {
            media: {
              mode:
                mediaSettings.mode === "none" ? "all" : mediaSettings.mode,
              dir: mediaDownloader.dir,
              types: [...mediaSettings.types],
              maxBytes: mediaSettings.maxBytes,
            } satisfies MediaInfo,
            mediaStats: () => mediaDownloader!.stats(),
          }
        : {}),
      baseTokens: incrementalMode ? incremental!.tokens : resume?.tokens ?? 0,
      baseMessageCount: incrementalMode
        ? incremental!.messageCount
        : resume?.messageCount ?? 0,
      incremental: incremental
        ? {
            outputPath: output,
            messageCount: incremental.messageCount,
            bytes: incremental.bytes,
            tokens: incremental.tokens,
            firstDate: incremental.firstDate,
            lastMessageId: incremental.lastMessageId,
            lastMessageDate: incremental.lastMessageDate,
          }
        : undefined,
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
    if (threads && incrementalMode) {
      switch (settings.format) {
        case "sqlite":
          threads.seed(loadSqliteThreadSeedsFromPath(output));
          break;
        case "jsonl":
          threads.seed(await loadJsonlThreadSeedsFromPath(output));
          break;
        case "toon":
          threads.seed(await loadToonThreadSeedsFromPath(output));
          break;
        default:
          // Markdown has no machine-readable thread fields.
          break;
      }
    }
    const since = settings.since ? Date.parse(`${settings.since}T00:00:00Z`) / 1000 : undefined;
    const until = settings.until ? Date.parse(`${settings.until}T23:59:59Z`) / 1000 : undefined;
    const replyTo = settings.topicId === 1 ? undefined : (settings.topicId ?? undefined);

    const messageSource: AsyncIterable<Api.Message> | Api.Message[] = fast
      ? (fastMessages ?? [])
      : service.client.iterMessages(settings.group.dialog.inputEntity, {
          reverse: true,
          replyTo,
          ...(resumeAfterId !== undefined ? { minId: resumeAfterId } : {}),
        });

    for await (const raw of messageSource) {
      if (signal.aborted) {
        return await finishCancelled();
      }
      if (!(raw instanceof Api.Message)) continue;
      // The real client honors minId, but mock/older iterators may not. Never
      // write a message at or below the retained resume/incremental point.
      if (resumeAfterId !== undefined && raw.id <= resumeAfterId) continue;
      const text = raw.message;
      const hasText = Boolean(text?.trim());
      // Without media, a message needs text. With media enabled, the media
      // target decides later whether the message has exportable content.
      if (!mediaEnabled && !hasText) continue;
      if (settings.topicId === 1 && !isGeneralTopicMessage(raw)) continue;
      if (since !== undefined && raw.date < since) continue;
      if (until !== undefined && raw.date > until) continue;
      if (settings.limit !== undefined) {
        // Incremental limits cap the messages added by this run; full and
        // resume exports keep the historical total-based limit.
        if (
          incrementalMode
            ? added >= settings.limit
            : written >= settings.limit
        ) {
          break;
        }
      }

      const contentHash = contentHashForMessage(raw);
      if (incrementalMode && stateStore) {
        // Edit history is not exported yet. A message whose stored content
        // hash differs is skipped and reported instead of duplicating it in a
        // format that cannot update an existing row.
        const existingHash = stateStore.getMessageHash(
          settings.group.id,
          raw.id,
        );
        if (existingHash !== null && existingHash !== contentHash) {
          skippedEdits.push(raw.id);
          continue;
        }
      }

      let mediaRecord = null;
      if (mediaEnabled && mediaDownloader) {
        // Download before writing the row so a failure cannot leave a row
        // pointing at a file that was never completed.
        const mediaResult = await mediaDownloader.ensure(raw, signal);
        mediaRecord = mediaResult.record;
        if (mediaResult.reason) {
          runWarnings.push(`Message ${raw.id}: ${mediaResult.reason}.`);
        }
      }
      if (!hasText && !mediaRecord) continue;

      const thread = threads?.resolve(raw);
      const record = formatMessage(raw, selected, thread);
      const recordWithMedia = mediaEnabled
        ? withMediaFields(record, mediaRecord)
        : record;
      const redacted = redactor?.redact(raw, recordWithMedia, thread) ?? {
        record: recordWithMedia,
        thread,
      };
      await writer.onBatch([
        { message: raw, record: redacted.record, thread: redacted.thread },
      ]);
      bytes = baseBytes + writer.bytes;
      tokens = baseTokens + writer.tokens;
      chunks = writer.chunks ?? 0;

      written += 1;
      added += 1;
      const iso = formatIsoDate(raw.date);
      if (canDeriveFirstDate && (!firstDate || iso < firstDate)) firstDate = iso;
      if (!lastDate || iso > lastDate) lastDate = iso;
      lastMessageId = raw.id;
      lastText =
        typeof redacted.record.text === "string"
          ? redacted.record.text
          : undefined;
      lastSender =
        typeof redacted.record.sender_name === "string"
          ? redacted.record.sender_name
          : undefined;
      pendingMessages.push({
        id: raw.id,
        contentHash,
      });

      if (added % STATE_CHECKPOINT_INTERVAL === 0) {
        await checkpoint();
        emitProgress(true);
      } else {
        emitProgress();
      }
    }

    if (signal.aborted) {
      return await finishCancelled();
    }

    if (skippedEdits.length > 0) {
      const sample = skippedEdits.slice(0, 10).join(", ");
      const suffix =
        skippedEdits.length > 10
          ? `, … (${skippedEdits.length - 10} more)`
          : "";
      runWarnings.push(
        `Skipped ${skippedEdits.length} edited message(s) whose stored content ` +
          `changed (ids: ${sample}${suffix}). Edit history is not exported yet.`,
      );
    }

    onEvent({ type: "phase", phase: "finalizing" });
    emitProgress(true);
    await checkpoint();
    await writer.finalize();
    if (redactor) {
      try {
        await redactor.save();
      } catch (error) {
        // The output is not renamed into place yet, so this is a normal export
        // failure with the partial output retained.
        throw new ExportFailure(
          `The export finished, but the redaction map could not be saved: ` +
            `${errorMessage(error)}`,
          undefined,
          progress(),
        );
      }
    }
    tokens = baseTokens + writer.tokens;
    if (incrementalMode) {
      bytes = (await stat(output)).size;
    } else {
      bytes = baseBytes + writer.bytes;
    }
    chunks = writer.chunks ?? 0;
    writer = undefined;

    if (!incrementalMode) {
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
    }

    if (stateStore && stateRecord) {
      persistMessages();
      try {
        stateStore.completeExport(stateRecord.exportId, {
          chunkManifestPath: chunked ? join(output, "manifest.json") : null,
          messageCount: written,
          bytes,
          tokens,
          firstMessageDate: firstDate ?? null,
          lastMessageId: lastMessageId ?? null,
          lastMessageDate: lastDate ?? null,
          ...(mediaEnabled && mediaDownloader
            ? {
                mediaFiles: mediaDownloader.stats().files,
                mediaBytes: mediaDownloader.stats().bytes,
              }
            : {}),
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
    // A no-op incremental run leaves the previous sidecar untouched.
    if (!incrementalMode || added > 0) {
      try {
        await writeOutputSidecar("complete", new Date().toISOString());
      } catch (error) {
        throw new ExportFailure(
          `The export finished, but its metadata file could not be written: ${errorMessage(error)}`,
          undefined,
          progress(),
        );
      }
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
        ...(mediaEnabled && mediaDownloader
          ? {
              mediaFiles: mediaDownloader.stats().files,
              mediaBytes: mediaDownloader.stats().bytes,
            }
          : {}),
        durationMs: Date.now() - started,
        path: output,
        added: incrementalMode ? added : written,
        mode: incrementalMode ? "incremental" : "full",
        exportId: stateRecord?.exportId ?? exportId,
        ...(fast ? { fast: true } : {}),
        ...(skippedEdits.length > 0
          ? { skippedEdits: skippedEdits.length }
          : {}),
        ...(runWarnings.length > 0 ? { warnings: runWarnings } : {}),
        ...(loadedPlugin ? { pluginName: loadedPlugin.settings.name } : {}),
      },
    };
  } catch (error) {
    if (writer) {
      try {
        await writer.abort();
        tokens = baseTokens + writer.tokens;
        if (incrementalMode) {
          try {
            bytes = (await stat(output)).size;
          } catch {
            bytes = baseBytes + writer.bytes;
          }
        } else {
          bytes = baseBytes + writer.bytes;
        }
        chunks = writer.chunks ?? 0;
      } catch {
        // Keep the partial output as-is.
      }
      writer = undefined;
    }
    if (signal.aborted) {
      return await finishCancelled();
    }

    // Best-effort: keep mappings and media index entries discovered before the
    // failure. The original failure remains the reported error.
    if (redactor) await redactor.save().catch(() => undefined);
    if (mediaDownloader) await mediaDownloader.flushIndex().catch(() => undefined);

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
