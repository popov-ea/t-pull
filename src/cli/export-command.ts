import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  defaultOutputPath,
  expandPath,
  isDirectory,
  pathExists,
} from "../core/config.js";
import { describeError } from "../core/errors.js";
import {
  ExportFailure,
  runExport,
  type ExportRuntime,
} from "../core/export.js";
import {
  findIncrementalPlan,
  type IncrementalLookup,
} from "../core/incremental.js";
import {
  isMediaEnabled,
  prepareMediaDirectory,
  resolveMediaDir,
  type MediaSettings,
} from "../core/media.js";
import {
  loadFormatterPlugin,
  type LoadedFormatterPlugin,
} from "../core/plugins.js";
import {
  discardResume,
  findResumePlan,
  supportsResume,
  type ResumeLookup,
} from "../core/resume.js";
import {
  isRedactionEnabled,
  loadRedactor,
  REDACTION_WARNING,
  type RedactionProvenance,
  type RedactionSettings,
  type Redactor,
} from "../core/redaction.js";
import { StateStore } from "../core/state.js";
import { TelegramService } from "../core/telegram.js";
import {
  outputExtension,
  type Compression,
  type ExportOutcome,
  type ExportSettings,
  type ExportFormat,
  type GroupSummary,
} from "../core/types.js";
import {
  CliUsageError,
  resolveExportOptions,
  type ExportArgs,
} from "./args.js";
import {
  loadConfigOrFail,
  loadCredentialsOrFail,
  loadResolvedProfile,
  resolveChat,
} from "./chat.js";
import {
  AUTH_HINT,
  CliFailure,
  CREDENTIAL_HINT,
  EXIT_AUTH,
  EXIT_CONFIG,
  EXIT_FLOOD,
  EXIT_PARTIAL,
  EXIT_SUCCESS,
  Reporter,
  classifyServiceError,
  errorMessage,
  isFloodWait,
  usageHuman,
  type CliDeps,
  type CliWriter,
} from "./report.js";


function chunkedFor(format: ExportFormat, enabled: boolean): boolean {
  return enabled && format !== "sqlite";
}

function presetOutputSuffix(compression: Compression): string {
  return compression === "zstd" ? ".jsonl.zst" : ".jsonl";
}

function assertPresetOutputPath(
  output: string,
  compression: Compression,
): void {
  const suffix = presetOutputSuffix(compression);
  if (!output.endsWith(suffix)) {
    throw new CliUsageError(
      `Preset exports produce JSONL: the output path must end with ${suffix} ` +
        `(got ${output}).`,
    );
  }
}

/**
 * `--restart` discards preset or plugin leftovers. Those exports are never
 * resumable, so no resume plan is involved; running state rows for the same
 * output are abandoned so the history does not keep a zombie export.
 */
async function discardSingleFilePartial(output: string): Promise<void> {
  for (const path of [
    `${output}.partial`,
    `${output}.partial.raw`,
    `${output}.partial.rows`,
  ]) {
    await rm(path, { force: true, recursive: true });
  }
  if (!(await pathExists(output))) {
    await rm(`${output}.meta.json`, { force: true });
  }
  const store = new StateStore();
  try {
    for (const row of store.listIncompleteExports()) {
      if (resolve(row.outputPath) === resolve(output)) {
        store.abandonExport(row.exportId);
      }
    }
  } finally {
    store.close();
  }
}

function isResumableMode(
  format: ExportFormat,
  compression: Compression,
  chunked: boolean,
): boolean {
  if (chunked) return false;
  if (format === "plugin") return false;
  if (format === "jsonl") return compression === "none";
  return format === "sqlite";
}

function partialConflictHint(output: string, resumable: boolean): string {
  const partial = `${output}.partial`;
  if (!resumable) {
    return (
      `A partial export already exists: ${partial}. This export mode ` +
      "cannot be resumed. Delete or move the partial output before exporting " +
      "to the same path again."
    );
  }
  return (
    `A partial export already exists: ${partial}. Pass --resume to continue ` +
    "it or --restart to discard it and start over."
  );
}

function partialHint(output: string, resumable: boolean): string {
  const partial = `${output}.partial`;
  if (!resumable) {
    return partialConflictHint(output, false);
  }
  return (
    `A partial export already exists: ${partial}. No unfinished export is ` +
    "recorded in the state database for this path. Delete or move the partial " +
    "output before exporting to the same path again."
  );
}

async function preflightFinalOutput(
  output: string,
  options: {
    overwrite: boolean;
    chunked: boolean;
  },
): Promise<void> {
  if (await pathExists(output)) {
    if (!options.overwrite) {
      throw new CliUsageError(
        `Output already exists: ${output}. Pass --overwrite to replace it.`,
      );
    }
    if (!options.chunked && (await isDirectory(output))) {
      throw new CliUsageError(
        `Output path is a directory: ${output}. Choose a file path or enable chunking.`,
      );
    }
  }
}

async function preflightPartialConflict(
  output: string,
  resumable: boolean,
): Promise<void> {
  if (await pathExists(`${output}.partial`)) {
    throw new CliUsageError(partialConflictHint(output, resumable));
  }
}

async function readExportId(
  output: string,
  chunked: boolean,
  format: ExportFormat,
  fallback?: string,
): Promise<string | null> {
  try {
    if (chunked) {
      const manifest = JSON.parse(
        await readFile(join(output, "manifest.json"), "utf8"),
      ) as { export_id?: unknown };
      return typeof manifest.export_id === "string"
        ? manifest.export_id
        : (fallback ?? null);
    }

    if (format === "sqlite") {
      const { default: Database } = await import("better-sqlite3");
      const db = new Database(output, { readonly: true, fileMustExist: true });
      try {
        const row = db
          .prepare("SELECT value FROM export_meta WHERE key = 'export_id'")
          .get() as { value?: unknown } | undefined;
        return typeof row?.value === "string" ? row.value : (fallback ?? null);
      } finally {
        db.close();
      }
    }

    const meta = JSON.parse(
      await readFile(`${output}.meta.json`, "utf8"),
    ) as { export_id?: unknown };
    return typeof meta.export_id === "string"
      ? meta.export_id
      : (fallback ?? null);
  } catch {
    return fallback ?? null;
  }
}

export async function runExportCommand(
  args: ExportArgs,
  deps: CliDeps,
  stdout: CliWriter,
  stderr: CliWriter,
  cwd: string,
): Promise<number> {
  // The reporter is replaced once the profile is known so profile-level
  // quiet/json_logs defaults apply to every event, including errors.
  let reporter = new Reporter(
    args.jsonLogs ? "json" : "human",
    args.quiet,
    stderr,
  );
  let service: TelegramService | undefined;
  let pluginSelected = false;

  try {
    const resolvedProfile = await loadResolvedProfile(args, cwd);
    const profile = resolvedProfile?.profile;
    if (profile) {
      reporter = new Reporter(
        args.jsonLogs || profile.jsonLogs === true ? "json" : "human",
        args.quiet || profile.quiet === true,
        stderr,
      );
    }

    const config = await loadConfigOrFail(deps);
    const options = resolveExportOptions(
      args,
      config,
      process.env,
      profile,
      cwd,
    );
    pluginSelected = options.formatter !== undefined;
    let loadedPlugin: LoadedFormatterPlugin | undefined;
    if (options.formatter) {
      // A plugin defines an arbitrary format, so there is no default
      // extension: the output must be explicit and must not be a directory.
      if (options.output === undefined) {
        throw new CliUsageError(
          "Formatter plugin exports require an explicit output path: the " +
            "plugin defines its own format and there is no default extension. " +
            "Pass --output or set output in the profile.",
        );
      }
      const explicitOutput = expandPath(options.output, cwd);
      if (await isDirectory(explicitOutput)) {
        throw new CliUsageError(
          `Output path is a directory: ${explicitOutput}. Formatter plugin ` +
            "exports are single files; choose a file path.",
        );
      }
      try {
        loadedPlugin = await loadFormatterPlugin(options.formatter, cwd);
      } catch (error) {
        throw new CliUsageError(errorMessage(error));
      }
    }
    const chunked = chunkedFor(options.format, options.chunking.enabled);
    const mediaEnabled = isMediaEnabled(options.media);
    // Preset and plugin outputs are never resumable; a partial conflict must
    // say so.
    const resumableMode =
      options.preset === undefined && options.formatter === undefined
        ? isResumableMode(options.format, options.compression, chunked)
        : false;

    // An explicit media directory can be validated before any network work.
    // The default sibling depends on the output path and is prepared by
    // runExport before it writes anything.
    if (mediaEnabled && options.media.dir !== undefined) {
      // Resolve relative to the CLI cwd, not later against process.cwd(), so
      // validation, the settings hash and the downloader all use one path.
      const mediaDir = expandPath(options.media.dir, cwd);
      try {
        await prepareMediaDirectory(mediaDir);
      } catch (error) {
        throw new CliUsageError(
          `Could not prepare the media directory: ${errorMessage(error)}`,
        );
      }
      options.media.dir = mediaDir;
    }

    const redactionSettings: RedactionSettings = {
      mode: options.redaction.mode,
      ids: options.redaction.ids,
      ...(options.redaction.mapPath !== undefined
        ? { mapPath: expandPath(options.redaction.mapPath, cwd) }
        : {}),
    };
    const redactionEnabled = isRedactionEnabled(redactionSettings);
    let redactor: Redactor | undefined;
    if (redactionEnabled) {
      // The map is created before any Telegram connection so a bad path or an
      // invalid map exits 2 without a network round trip.
      try {
        redactor = await loadRedactor(redactionSettings);
      } catch (error) {
        throw new CliUsageError(
          `Could not prepare redaction: ${errorMessage(error)}`,
        );
      }
      reporter.warning(REDACTION_WARNING);
    }

    const credentials = await loadCredentialsOrFail(deps);
    if (!credentials) {
      throw new CliUsageError(
        `Telegram API credentials are missing. ${CREDENTIAL_HINT}`,
      );
    }

    // A path that is already known can fail before a network connection is
    // made. Default paths need the resolved group title, so they are checked
    // again after the group is known.
    if (options.incremental && options.output !== undefined) {
      const explicitOutput = expandPath(options.output, cwd);
      if (!(await pathExists(explicitOutput))) {
        throw new CliUsageError(
          `The previous output is missing: ${explicitOutput}. ` +
            "Run a full export first.",
        );
      }
    }
    if (options.output !== undefined && !options.resume && !options.incremental) {
      const explicitOutput = expandPath(options.output, cwd);
      if (options.preset) {
        assertPresetOutputPath(explicitOutput, options.compression);
      }
      await preflightFinalOutput(explicitOutput, {
        overwrite: options.overwrite,
        chunked,
      });
      // Non-resumable leftovers can fail before opening a connection. A
      // resumable partial needs the state lookup, and --restart may discard a
      // preset partial, so those are handled after the group is resolved.
      if (!resumableMode && !options.restart) {
        await preflightPartialConflict(explicitOutput, resumableMode);
      }
    }

    try {
      service = await (
        deps.createService ?? TelegramService.create
      )(credentials);
    } catch (error) {
      throw classifyServiceError(error, "startup");
    }

    let authorized: boolean;
    try {
      authorized = await service.isAuthorized();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }
    if (!authorized) {
      throw new CliFailure(EXIT_AUTH, {
        message: "Not signed in to Telegram.",
        hint: AUTH_HINT,
        fatalAuth: true,
      });
    }

    let groups: GroupSummary[];
    try {
      groups = await service.groups();
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }

    let group: GroupSummary;
    try {
      group = resolveChat(groups, options.chat);
    } catch (error) {
      if (error instanceof CliUsageError) throw error;
      throw new CliUsageError(`Could not resolve the chat: ${errorMessage(error)}`);
    }

    let topicId = options.topic;
    let topicLabel: string;
    if (topicId === null) {
      topicLabel = "Entire group";
    } else if (topicId === 1) {
      topicLabel = "General";
    } else {
      if (!group.isForum) {
        throw new CliUsageError(
          `Topic ${topicId} is only available in forum groups; ` +
            `"${group.title}" is not a forum.`,
        );
      }
      let resolvedLabel: string | undefined;
      try {
        if (typeof service.topics === "function") {
          const topics = await service.topics(group);
          resolvedLabel = topics.find((topic) => topic.id === topicId)?.title;
        }
      } catch {
        resolvedLabel = undefined;
      }
      topicLabel = resolvedLabel ?? `Topic ${topicId}`;
    }

    const outputDir = expandPath(options.outputDir, cwd);
    const extension = chunked
      ? ""
      : outputExtension(options.format, options.compression);
    const baseTitle =
      topicId === null ? group.title : `${topicLabel} - ${group.title}`;

    let output: string;
    if (options.output !== undefined) {
      output = expandPath(options.output, cwd);
    } else {
      output = defaultOutputPath(baseTitle, outputDir, extension);
      // defaultOutputPath always adds an extension separator; a chunked export
      // is a folder and must not keep a trailing dot.
      if (chunked && output.endsWith(".")) output = output.slice(0, -1);
    }
    if (options.preset) {
      assertPresetOutputPath(output, options.compression);
    }

    if (!options.resume && !options.incremental) {
      await preflightFinalOutput(output, {
        overwrite: options.overwrite,
        chunked,
      });
    }

    const mediaSettings: MediaSettings | undefined = mediaEnabled
      ? {
          mode: options.media.mode,
          types: [...options.media.types],
          maxBytes: options.media.maxBytes,
          ...(options.media.dir !== undefined
            ? { dir: expandPath(options.media.dir, cwd) }
            : {}),
        }
      : undefined;
    const mediaDir =
      mediaSettings !== undefined
        ? resolveMediaDir(mediaSettings, output, cwd)
        : undefined;
    const settings: ExportSettings = {
      group,
      topicId,
      topicLabel,
      fields: options.fields,
      since: options.since,
      until: options.until,
      limit: options.limit,
      output,
      overwrite: options.overwrite,
      format: options.format,
      compression: options.compression,
      threading: options.threading,
      chunking: options.chunking,
      ...(redactionEnabled ? { redaction: redactionSettings } : {}),
      ...(mediaSettings ? { media: mediaSettings } : {}),
      ...(options.preset ? { preset: options.preset } : {}),
      ...(loadedPlugin ? { plugin: loadedPlugin.settings } : {}),
    };
    const resumable = supportsResume(settings);
    let runtime: ExportRuntime | undefined;

    if (options.incremental) {
      let plan: IncrementalLookup;
      try {
        plan = await findIncrementalPlan(settings, output);
      } catch (error) {
        throw new CliUsageError(
          `Could not check the incremental export state: ${errorMessage(error)}`,
        );
      }
      for (const warning of plan.warnings) reporter.warning(warning);
      if (!plan.available) {
        throw new CliFailure(EXIT_CONFIG, {
          message: `The export cannot be extended incrementally: ${plan.reason}`,
          fatalAuth: false,
        });
      }
      runtime = { incremental: plan };
    } else if (options.resume) {
      if (!resumable) {
        const partial = `${output}.partial`;
        if (!(await pathExists(partial))) {
          // There is nothing to resume for this mode. Only an existing partial
          // is a configuration error, as required for chunked/zstd exports.
          reporter.nothingToResume();
          return EXIT_SUCCESS;
        }
        throw new CliUsageError(
          "This export cannot be resumed. Only unfinished single-file JSONL " +
            "exports without compression and SQLite exports can be resumed. " +
            `Delete or move the partial output (${partial}) before exporting again.`,
        );
      }

      let plan: ResumeLookup | null;
      try {
        plan = await findResumePlan(settings, output);
      } catch (error) {
        throw new CliUsageError(
          `Could not check the export state database: ${errorMessage(error)}`,
        );
      }

      if (!plan) {
        reporter.nothingToResume();
        return EXIT_SUCCESS;
      }
      if (!plan.available) {
        for (const warning of plan.warnings) reporter.warning(warning);
        throw new CliFailure(
          EXIT_PARTIAL,
          {
            message: `The unfinished export cannot be resumed: ${plan.reason}`,
            fatalAuth: false,
          },
          plan.partialPath,
        );
      }
      for (const warning of plan.warnings) reporter.warning(warning);
      runtime = { resume: plan };
    } else if (options.restart) {
      if (options.preset || options.formatter) {
        try {
          await discardSingleFilePartial(output);
        } catch (error) {
          throw new CliUsageError(
            `Could not discard the unfinished export: ${errorMessage(error)}`,
          );
        }
      }
      let plan: ResumeLookup | null = null;
      if (resumable) {
        try {
          plan = await findResumePlan(settings, output);
        } catch (error) {
          throw new CliUsageError(
            `Could not check the export state database: ${errorMessage(error)}`,
          );
        }
      }
      if (plan) {
        try {
          await discardResume(plan);
        } catch (error) {
          throw new CliUsageError(
            `Could not discard the unfinished export: ${errorMessage(error)}`,
          );
        }
      }
      if (await pathExists(`${output}.partial`)) {
        throw new CliUsageError(partialHint(output, resumable));
      }
    } else {
      let plan: ResumeLookup | null = null;
      if (resumable) {
        try {
          plan = await findResumePlan(settings, output);
        } catch (error) {
          throw new CliUsageError(
            `Could not check the export state database: ${errorMessage(error)}`,
          );
        }
      }
      if (plan) {
        throw new CliUsageError(
          `An unfinished export exists for ${output}. Pass --resume to ` +
            "continue it or --restart to discard the partial output and start over.",
        );
      }
      if (await pathExists(`${output}.partial`)) {
        throw new CliUsageError(partialHint(output, resumable));
      }
    }

    if (await pathExists(`${output}.partial`)) {
      // A resume plan may legitimately point at the partial. Other branches
      // have already rejected leftovers; this is the last safety net.
      if (!options.resume && !options.incremental) {
        throw new CliUsageError(partialHint(output, resumable));
      }
    }

    let estimatedTotal: number | undefined;
    if (!options.incremental) {
      try {
        if (typeof service.estimate === "function") {
          const total = await service.estimate(group, topicId);
          estimatedTotal =
            typeof total === "number" && Number.isFinite(total)
              ? total
              : undefined;
        }
      } catch {
        estimatedTotal = undefined;
      }
    }

    const controller =
      deps.createAbortController?.() ?? new AbortController();
    const forceExit = deps.forceExit ?? ((code: number) => process.exit(code));
    let signalCount = 0;
    const onSignal = (): void => {
      signalCount += 1;
      if (signalCount === 1) {
        controller.abort();
        return;
      }
      forceExit(EXIT_PARTIAL);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    let exportStarted = false;
    let outcome: ExportOutcome;
    // Provenance is attached to every run mode, including resume, incremental
    // and --restart, without changing resume/incremental matching.
    const exportRuntime: ExportRuntime | undefined =
      runtime || options.profile || redactor || loadedPlugin || options.fast
        ? {
            ...runtime,
            ...(options.profile ? { profile: options.profile } : {}),
            ...(redactor ? { redactor } : {}),
            ...(loadedPlugin ? { plugin: loadedPlugin } : {}),
            ...(options.fast ? { fast: true } : {}),
          }
        : undefined;
    try {
      outcome = await runExport(
        service,
        { ...settings, estimatedTotal },
        controller.signal,
        (event) => {
          if (event.type === "phase") {
            // A fast fetch runs before the writer opens; a takeout, flood or
            // fetch failure after this point is still "started" for exit 5.
            if (event.phase === "exporting" || event.phase === "fetching") {
              exportStarted = true;
            }
            reporter.phase(event.phase);
          } else if (event.type === "warning") {
            reporter.warning(event.message);
          } else {
            reporter.progress(event.progress);
          }
        },
        exportRuntime,
      );
    } catch (error) {
      if (error instanceof ExportFailure) {
        const human = describeError(error);
        // A formatter plugin owns its partial output once its writer opened,
        // even when create()/init() failed before the first batch. Keep the
        // standard partial-failure exit code for those runs.
        const started =
          exportStarted || (pluginSelected && error.partialPath !== undefined);
        const exitCode = human.fatalAuth
          ? EXIT_AUTH
          : isFloodWait(human)
            ? EXIT_FLOOD
            : started
              ? EXIT_PARTIAL
              : EXIT_CONFIG;
        throw new CliFailure(exitCode, human, error.partialPath);
      }
      throw classifyServiceError(error, "runtime");
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    if (outcome.status === "cancelled") {
      reporter.cancelled(outcome.partialPath);
      return EXIT_PARTIAL;
    }

    if (outcome.status === "error") {
      const exitCode = outcome.error.fatalAuth
        ? EXIT_AUTH
        : isFloodWait(outcome.error)
          ? EXIT_FLOOD
          : EXIT_PARTIAL;
      throw new CliFailure(exitCode, outcome.error, outcome.partialPath);
    }

    for (const warning of outcome.result.warnings ?? []) {
      reporter.warning(warning);
    }
    const nothingNew =
      options.incremental && outcome.result.added === 0;
    if (nothingNew) reporter.nothingNew();

    const exportId =
      outcome.result.exportId ??
      (await readExportId(
        outcome.result.path,
        chunked,
        options.format,
        runtime?.resume?.exportId,
      ));

    const redactionProvenance: RedactionProvenance | undefined =
      redactionEnabled ? redactor?.provenance() : undefined;

    if (options.jsonLogs) {
      stdout.write(
        `${JSON.stringify({
          status: "done",
          output: outcome.result.path,
          format: options.format,
          messages: outcome.result.count,
          bytes: outcome.result.bytes,
          tokens: outcome.result.tokens ?? 0,
          chunks: outcome.result.chunks ?? 0,
          export_id: exportId,
          mode: outcome.result.mode ?? (options.incremental ? "incremental" : "full"),
          added: outcome.result.added ?? outcome.result.count,
          skipped_edits: outcome.result.skippedEdits ?? 0,
          ...(outcome.result.fast ? { fast: true } : {}),
          ...(mediaSettings
            ? {
                media: {
                  mode: mediaSettings.mode,
                  types: mediaSettings.types,
                  max_bytes: mediaSettings.maxBytes,
                  dir: mediaDir,
                  files: outcome.result.mediaFiles ?? 0,
                  bytes: outcome.result.mediaBytes ?? 0,
                },
              }
            : {}),
          ...(redactionProvenance
            ? {
                redaction: {
                  mode: redactionProvenance.mode,
                  ids: redactionProvenance.ids,
                  map_hash: redactionProvenance.mapHash,
                },
              }
            : {}),
          ...(options.profile
            ? {
                profile: options.profile.name,
                profile_hash: options.profile.hash,
              }
            : {}),
          ...(options.preset
            ? {
                preset: {
                  name: options.preset.name,
                  rules_hash: options.preset.rulesHash,
                },
              }
            : {}),
          ...(loadedPlugin
            ? {
                plugin: {
                  name: loadedPlugin.settings.name,
                  module: loadedPlugin.settings.module,
                  api_version: loadedPlugin.settings.apiVersion,
                  options_hash: loadedPlugin.settings.optionsHash,
                },
              }
            : {}),
        })}\n`,
      );
    } else if (!nothingNew) {
      reporter.done(
        outcome.result,
        redactionEnabled,
        options.preset?.name,
      );
    }

    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      reporter.error(usageHuman(error.message), EXIT_CONFIG);
      return EXIT_CONFIG;
    }
    if (error instanceof CliFailure) {
      reporter.error(error.human, error.exitCode, error.partialPath);
      return error.exitCode;
    }
    const human = describeError(error);
    reporter.error(human, service === undefined ? EXIT_CONFIG : EXIT_PARTIAL);
    return service === undefined ? EXIT_CONFIG : EXIT_PARTIAL;
  } finally {
    if (service) {
      try {
        await service.close();
      } catch {
        // Closing never changes the export outcome.
      }
    }
  }
}
