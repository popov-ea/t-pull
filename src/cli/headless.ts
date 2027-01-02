import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  defaultOutputPath,
  expandPath,
  isDirectory,
  loadConfig as defaultLoadConfig,
  loadCredentials as defaultLoadCredentials,
  pathExists,
} from "../core/config.js";
import { describeError } from "../core/errors.js";
import {
  ExportFailure,
  runExport,
  type ExportRuntime,
} from "../core/export.js";
import { formatBytes, formatDuration } from "../core/format.js";
import {
  findIncrementalPlan,
  type IncrementalLookup,
} from "../core/incremental.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  isMediaEnabled,
  normalizeMediaTypes,
  prepareMediaDirectory,
  resolveMediaDir,
  type MediaSettings,
} from "../core/media.js";
import {
  discardResume,
  findResumePlan,
  supportsResume,
  type ResumeLookup,
} from "../core/resume.js";
import {
  loadFormatterPlugin,
  type LoadedFormatterPlugin,
} from "../core/plugins.js";
import {
  emptyProfilesFile,
  loadProfilesFile,
  ProfileError,
  profileHash,
  resolveProfile,
  resolveProfilesPath,
  type ProfilesFile,
  type ResolvedProfile,
} from "../core/profiles.js";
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
  formatTokens,
  outputExtension,
  type AppConfig,
  type Compression,
  type Credentials,
  type ExportOutcome,
  type ExportPhase,
  type ExportProgress,
  type ExportResult,
  type ExportSettings,
  type ExportFormat,
  type GroupSummary,
  type HumanError,
  type TopicSummary,
} from "../core/types.js";
import {
  CLI_NAME,
  CliUsageError,
  parseExportCommand,
  parseListChatsCommand,
  parseListProfilesCommand,
  parseListTopicsCommand,
  resolveExportOptions,
  type ExportArgs,
} from "./args.js";
import {
  parsePushCommand,
  pushHelpText,
  runPushCommand,
} from "./push.js";

export const EXIT_SUCCESS = 0;
export const EXIT_CONFIG = 2;
export const EXIT_AUTH = 3;
export const EXIT_FLOOD = 4;
export const EXIT_PARTIAL = 5;

const CREDENTIAL_HINT =
  "Set TELEGRAM_API_ID and TELEGRAM_API_HASH, or run `t-pull` " +
  "once to save credentials.";
const AUTH_HINT =
  "Sign in once via `t-pull` (the TUI), then run this command again.";

export interface CliWriter {
  write(chunk: string): unknown;
}

export interface CliDeps {
  createService?: (credentials: Credentials) => Promise<TelegramService>;
  loadConfig?: () => Promise<AppConfig>;
  loadCredentials?: () => Promise<Credentials | null>;
  stdout?: CliWriter;
  stderr?: CliWriter;
  cwd?: string;
  /** Test hook. Production uses process.env. */
  env?: NodeJS.ProcessEnv;
  /** Test hook. Production uses a fresh AbortController per export. */
  createAbortController?: () => AbortController;
  /** Test hook for a second SIGINT/SIGTERM. Production exits immediately. */
  forceExit?: (code: number) => void;
}

class CliFailure extends Error {
  constructor(
    readonly exitCode: number,
    readonly human: HumanError,
    readonly partialPath?: string,
  ) {
    super(human.message);
    this.name = "CliFailure";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readVersion(): string {
  try {
    const raw = readFileSync(
      new URL("../../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function helpText(): string {
  return `\
${CLI_NAME} ${readVersion()}

Scriptable, no-TTY Telegram group exporter. The interactive interface is
\`t-pull\`; both commands share the same export engine, state store
and resume logic.

Usage:
  ${CLI_NAME} export --chat <id|@username|title> --output <path> [options]
  ${CLI_NAME} export --profile <name> [--profiles <path>] [options]
  ${CLI_NAME} push --input <path> --collection <name> \\
    --embeddings openai|ollama|none [options]
  ${CLI_NAME} list-chats [--json]
  ${CLI_NAME} list-topics --chat <id|@username|title> [--json]
  ${CLI_NAME} list-profiles [--json] [--profiles <path>]
  ${CLI_NAME} --help
  ${CLI_NAME} --version

Commands:
  export         Export a group to a file or, with chunking, to a folder.
  push           Push an existing JSONL or SQLite export to Qdrant.
  list-chats     List groups available to the signed-in account.
  list-topics    List forum topics for one group.
  list-profiles  List named export profiles from the profiles file.

Export options:
  --chat <id|@username|title>  Group to export. Required unless the profile
                               provides chat.
  --output <path>              Output file, or folder when chunking.
                               Defaults to the config output directory.
  --format <format>            toon, jsonl, markdown or sqlite.
  --fields <list>              all, or comma-separated: id,date,sender_id,
                               sender_name,reply_to_id,edited_at.
  --compression <mode>         none or zstd. Ignored for sqlite.
  --threading <mode>           flat, nested or both.
  --topic <id>                 Forum topic id. 1 is General; default is the
                               entire group.
  --since <YYYY-MM-DD>         Inclusive UTC start date.
  --until <YYYY-MM-DD>         Inclusive UTC end date.
  --limit <n>                  Stop after a positive number of messages. For
                               incremental runs, limit the messages added by
                               that run.
  --overwrite                  Replace an existing final output.
  --max-tokens <n>             Enable chunking with a token budget of at
                               least 128. SQLite stays a single file.
  --no-chunk                   Disable chunking even when config enables it.
  --tokenizer <profile>        o200k, cl100k, claude, gemini or generic.
  --safety-margin <0-50>       Chunk budget safety margin percentage.
  --chunk-overlap <0-10>       Messages repeated between chunks.
  --resume                     Continue an unfinished single-file JSONL or
                               SQLite export.
  --restart                    Discard an unfinished export and start over.
                               The final output is never deleted.
  --incremental                Append new messages to an existing completed
                               single-file output. Requires the same chat,
                               settings and output path. Not available for
                               chunked or zstd-compressed exports.
  --fast                       Opt-in fast fetch: an MTProto takeout session
                               where possible plus bounded parallel range
                               requests. Text-only full exports only: resume,
                               incremental and media are rejected. The output
                               is identical to a normal export. May hit
                               account limits; no speed guarantee.
  --json-logs                  One JSON object per line on stderr; a final
                               summary JSON object on stdout.
  --quiet                      Suppress human progress. Errors are shown.
  --redact <mode>              none, basic or strict. Best-effort text
                               redaction; strict also replaces names and
                               usernames of senders seen during the run.
  --redact-ids <mode>          none, hash or placeholder. Applies to sender_id
                               only; message ids, reply ids and thread roots
                               stay numeric for resume and threading.
  --redactions <path>          Redaction map path. Auto-created with mode 0600.
                               Defaults to ~/.config/t-pull/redactions.json.
                               Allowed without a redaction mode but then unused.
  --media <mode>               none, photos or all. Default none. photos
                               downloads photos only; all downloads photos and
                               documents filtered by --media-types.
  --media-types <list>         Comma-separated photo,video,audio,document.
                               Defaults to photo for photos mode and all four
                               for all mode. Documents are classified by their
                               Telegram attributes and MIME type.
  --media-max-size <bytes>     Skip media whose declared size is larger.
                               Positive whole number of bytes. Default 52428800
                               (50 MiB).
  --media-dir <path>           Media directory. Defaults to <output>.media next
                               to the output. Relative paths resolve against the
                               current directory; ~ expands to the home
                               directory.
  --profile <name>             Apply defaults from a named profile. Flags and
                               environment variables override profile values.
  --profiles <path>            Profiles file path. Requires --profile for
                               export. Defaults to
                               ~/.config/t-pull/profiles.json.
  --preset <name>              none, qa, decisions or action-items. Replaces
                               the normal export with a JSONL dataset: a header
                               line with the system prompt, then one item per
                               extraction. Single file only; resume,
                               incremental and chunking are not supported.
  --preset-rules <path>        Preset rules override JSON. Missing file uses
                               the built-in English/Russian cues. Defaults to
                               ~/.config/t-pull/presets.json.
  --formatter <module>         Custom formatter plugin module: package name,
                               relative path or absolute path. The plugin
                               defines the output format. CLI-only; the TUI
                               cannot apply plugin profiles.
  --formatter-options <json>   JSON options passed to the plugin. May contain
                               secrets: the exporter stores only a SHA-256
                               hash, never the options.
  -h, --help                   Show this help.
  -v, --version                Print the version.

Environment:
  TELEGRAM_API_ID, TELEGRAM_API_HASH   Telegram API credentials.
  T_PULL_STATE_DB             State database path.
  T_PULL_PROFILES             Profiles file path.
  T_PULL_FORMAT               toon, jsonl, markdown or sqlite.
  T_PULL_THREADING            flat, nested or both.
  T_PULL_COMPRESSION          none or zstd.
  T_PULL_FIELDS               all, or a comma-separated field list.
  T_PULL_TOKENIZER            o200k, cl100k, claude, gemini or generic.
  T_PULL_OUTPUT_DIR           Default output directory.
  T_PULL_REDACT               none, basic or strict.
  T_PULL_REDACT_IDS           none, hash or placeholder.
  T_PULL_REDACTIONS           Redaction map path.
  T_PULL_MEDIA                none, photos or all.
  T_PULL_MEDIA_TYPES          Comma-separated media type list.
  T_PULL_MEDIA_MAX_SIZE       Maximum declared media size in bytes.
  T_PULL_MEDIA_DIR            Media directory path.
  T_PULL_PRESET               none, qa, decisions or action-items.
  T_PULL_PRESET_RULES         Preset rules override file path.
  T_PULL_FORMATTER            Formatter plugin module.
  T_PULL_FORMATTER_OPTIONS    JSON options for the formatter plugin.
  T_PULL_FAST                 1/true enables the opt-in fast fetch.

Presets are deterministic and offline. A preset forces JSONL, all fields,
nested threading and no chunking; compression none or zstd is allowed. The
output path must end with .jsonl (or .jsonl.zst). Resume, incremental and
--max-tokens are rejected with exit 2. --restart discards an unfinished preset
output. The interactive app selects presets on its Preset screen.

Formatter plugins are loaded with full trust: they run arbitrary local code in
the exporter process. The v1 contract is the t-pull/formatter
subpath. Plugin output is a single-file text format: all fields, nested
threading, compression none, and no chunking, resume or incremental mode. The
output path is required because there is no default extension. --preset,
--format, --compression zstd, --max-tokens, --resume and --incremental are
rejected with exit 2 before connecting; --restart discards a partial. State
and the .meta.json sidecar store the plugin module, name, API version and
option/module hashes only, never the options.

Redaction is best-effort and always warns: it may miss PII, especially names
first seen in later messages. The map contains original values, is written
with mode 0600 and is never logged. A map file is a JSON object with
"schema_version": 1 and a "replacements" object from raw values to placeholders;
a flat raw-to-placeholder object is also accepted.

Precedence: flags, then environment variables, then the selected profile, then
the config file, then built-in defaults. A profile is validated against
schema/profiles.schema.json before connecting to Telegram.

Media is optional and off by default. Files are written next to the output
(<output>.media unless --media-dir is set) with generated names, mode 0600 and
a hidden .media-index.json. Downloads are resumable through <name>.part and
deduplicated by file identity. A text-only export started without --media is
byte-identical to earlier versions.

Fast mode (--fast or T_PULL_FAST=1) is an opt-in fetch strategy for
full text exports. It opens an MTProto takeout session where possible and
fetches contiguous id ranges in parallel, deduplicates by id and sorts
ascending before the normal formatter pipeline. If a takeout session is
unavailable it warns and continues without one. The same settings produce
identical output; fast mode does not change the settings hash. It rejects
resume, incremental mode and media, may hit account limits, and cannot be
selected in the TUI (fast profiles are CLI-only). There is no speed guarantee;
live benchmarks need your own credentials.

Push reads an existing JSONL or SQLite export and writes one Qdrant point per
message. It never reads Telegram and never touches the TUI, credentials or the
state database. Point ids are deterministic per chat and message, and a rerun
embeds only messages whose content hash is new or changed. Push accepts only
single files (no chunk folders, TOON, Markdown or .zst) and does no token
chunking: long messages go to the embedding provider as-is. Deletions are not
detected unless --sync is set, so points for removed source messages remain;
--sync removes stale points in the same chat scope; --recreate rebuilds the
collection. Run \`${CLI_NAME} push --help\` for flags and environment.

Exit codes:
  0  Success, list-chats finished, --resume found nothing to resume, an
     incremental export found nothing new, or a push completed with nothing
     to do.
  2  Configuration or usage error: bad flags/env/date/fields/topic, bad or
     missing profiles, bad preset rules, an invalid or unwritable redaction
     map, missing credentials, unknown or ambiguous chat, an output/partial
     conflict, an incremental base that is missing or cannot be verified, or
     a push input/configuration/collection-size mismatch.
  3  Authentication error: not signed in or a fatal session error.
  4  Flood wait exhausted: Telegram asked the client to wait longer than the
     client waits automatically.
  5  Export failed or was cancelled after it started; the partial output is
     kept. For push: embedding or Qdrant failure after processing started.
  1  Unexpected crash.

Progress and errors go to stderr. Export data is written only to the output
path. Run \`t-pull\` once to sign in; the CLI never prompts. Chunked
and zstd-compressed exports cannot be resumed or extended incrementally.
`;
}

function usageHuman(message: string): HumanError {
  return {
    message,
    hint: `Run \`${CLI_NAME} --help\` for usage.`,
    fatalAuth: false,
  };
}

function isFloodWait(human: HumanError): boolean {
  return /FLOOD_WAIT_\d+/.test(`${human.code ?? ""} ${human.message}`);
}

function isCredentialError(human: HumanError): boolean {
  return (
    human.code === "API_ID_INVALID" ||
    human.code === "API_HASH_INVALID" ||
    human.code === "API_ID_PUBLISHED_FLOOD"
  );
}

function classifyServiceError(
  error: unknown,
  phase: "startup" | "runtime",
): CliFailure {
  const human = describeError(error);
  if (human.fatalAuth) return new CliFailure(EXIT_AUTH, human);
  if (isFloodWait(human)) return new CliFailure(EXIT_FLOOD, human);
  if (phase === "startup" && isCredentialError(human)) {
    return new CliFailure(EXIT_CONFIG, {
      ...human,
      hint: CREDENTIAL_HINT,
    });
  }
  return new CliFailure(EXIT_PARTIAL, human);
}

function humanErrorText(human: HumanError, partialPath?: string): string {
  let text = `Error: ${human.message}\n`;
  if (human.code) text += `Code: ${human.code}\n`;
  if (human.hint) text += `Hint: ${human.hint}\n`;
  if (partialPath) text += `Partial export kept: ${partialPath}\n`;
  return text;
}

type ReporterMode = "human" | "json";

class Reporter {
  private lastProgressAt = 0;
  private lastPercent = -1;
  private lastWritten = -1;

  constructor(
    private readonly mode: ReporterMode,
    private readonly quiet: boolean,
    private readonly stderr: CliWriter,
  ) {}

  phase(phase: ExportPhase): void {
    if (this.mode === "json") {
      this.json({ event: "phase", phase });
      return;
    }
    if (this.quiet) return;
    this.stderr.write(`${phaseLabel(phase)}\n`);
  }

  progress(progress: ExportProgress): void {
    const percent =
      progress.total !== undefined && progress.total > 0
        ? Math.floor((progress.written / progress.total) * 100)
        : undefined;

    if (!this.shouldEmit(progress, percent)) return;

    if (this.mode === "json") {
      this.json({
        event: "progress",
        exported: progress.written,
        total: progress.total ?? null,
        bytes: progress.bytes,
        tokens: progress.tokens ?? null,
        chunks: progress.chunks ?? null,
        ...(percent === undefined ? {} : { percent }),
      });
      return;
    }

    if (this.quiet) return;
    const totalText =
      progress.total !== undefined ? ` / ~${progress.total}` : "";
    const percentText = percent === undefined ? "" : ` (${percent}%)`;
    const chunksText =
      progress.chunks === undefined ? "" : ` · ${progress.chunks} chunks`;
    this.stderr.write(
      `Progress: ${progress.written}${totalText}${percentText} messages · ` +
        `${formatBytes(progress.bytes)} · ` +
        `${formatTokens(progress.tokens ?? 0)} tokens${chunksText} · ` +
        `${formatDuration(progress.elapsedMs)}\n`,
    );
  }

  warning(message: string): void {
    if (this.mode === "json") {
      this.json({ event: "warning", message });
      return;
    }
    this.stderr.write(`Warning: ${message}\n`);
  }

  error(human: HumanError, exitCode: number, partialPath?: string): void {
    if (this.mode === "json") {
      this.json({
        event: "error",
        message: human.message,
        code: human.code ?? null,
        hint: human.hint ?? null,
        exit_code: exitCode,
        ...(partialPath === undefined ? {} : { partial: partialPath }),
      });
      return;
    }
    this.stderr.write(humanErrorText(human, partialPath));
  }

  cancelled(partialPath: string): void {
    const message = `Export cancelled. The partial output is kept at ${partialPath}.`;
    if (this.mode === "json") {
      this.json({
        event: "cancelled",
        message,
        exit_code: EXIT_PARTIAL,
        partial: partialPath,
      });
      return;
    }
    this.stderr.write(`${message}\n`);
  }

  nothingToResume(): void {
    const message = "No unfinished export found; nothing to resume.";
    if (this.mode === "json") {
      this.json({
        event: "nothing-to-resume",
        message,
        exit_code: EXIT_SUCCESS,
      });
      return;
    }
    this.stderr.write(`${message}\n`);
  }

  nothingNew(): void {
    const message = "Nothing new; output unchanged.";
    if (this.mode === "json") {
      this.json({
        event: "nothing-new",
        message,
        added: 0,
        exit_code: EXIT_SUCCESS,
      });
      return;
    }
    this.stderr.write(`${message}\n`);
  }

  done(result: ExportResult, redacted = false, presetName?: string): void {
    if (this.mode === "json") return;
    const addedText =
      result.mode === "incremental" && result.added !== undefined
        ? ` (${result.added} new)`
        : "";
    const mediaText =
      result.mediaFiles === undefined
        ? ""
        : ` · ${result.mediaFiles} media files · ` +
          `${formatBytes(result.mediaBytes ?? 0)}`;
    const presetText = presetName ? ` · preset ${presetName}` : "";
    const pluginText = result.pluginName ? ` · plugin ${result.pluginName}` : "";
    const fastText = result.fast ? " · fast" : "";
    this.stderr.write(
      `Done: ${result.path} · ${result.count} messages${addedText} · ` +
        `${formatBytes(result.bytes)} · ${formatTokens(result.tokens ?? 0)} tokens · ` +
        `${result.chunks ?? 0} chunks${mediaText}${presetText}${pluginText}${fastText} · ` +
        `${formatDuration(result.durationMs)}` +
        `${redacted ? " · redacted" : ""}\n`,
    );
  }

  private shouldEmit(
    progress: ExportProgress,
    percent: number | undefined,
  ): boolean {
    const now = Date.now();
    if (this.lastProgressAt === 0) {
      this.lastProgressAt = now;
      this.lastPercent = percent ?? -1;
      this.lastWritten = progress.written;
      return true;
    }

    // A repeated checkpoint at the same count is not progress.
    if (progress.written === this.lastWritten) return false;

    const elapsed = now - this.lastProgressAt;
    const percentStep =
      percent !== undefined && this.lastPercent >= 0
        ? percent - this.lastPercent
        : 0;
    const atEnd =
      progress.total !== undefined &&
      progress.total > 0 &&
      progress.written >= progress.total;

    // The 500 ms floor keeps tiny exports from printing once per message while
    // still honoring "about once a second or every 5 percent".
    if (elapsed >= 1000 || atEnd || (elapsed >= 500 && percentStep >= 5)) {
      this.lastProgressAt = now;
      this.lastPercent = percent ?? -1;
      this.lastWritten = progress.written;
      return true;
    }
    return false;
  }

  private json(value: Record<string, unknown>): void {
    this.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), ...value })}\n`,
    );
  }
}

function phaseLabel(phase: ExportPhase): string {
  switch (phase) {
    case "preparing":
      return "Preparing output...";
    case "fetching":
      return "Fetching messages (fast mode)...";
    case "exporting":
      return "Exporting messages...";
    case "finalizing":
      return "Finalizing output...";
  }
}

function candidateList(groups: readonly GroupSummary[]): string {
  if (groups.length === 0) return "  (no groups are available)";
  return groups
    .map((group) => {
      const flags = [
        group.archived ? "archived" : undefined,
        group.isForum ? "forum" : undefined,
      ].filter(Boolean);
      return (
        `  ${group.id}  ${group.title}` +
        (group.username ? `  @${group.username}` : "") +
        (flags.length > 0 ? `  [${flags.join(", ")}]` : "")
      );
    })
    .join("\n");
}

function resolveChat(
  groups: readonly GroupSummary[],
  query: string,
): GroupSummary {
  const exactId = groups.find((group) => group.id === query);
  if (exactId) return exactId;

  if (query.startsWith("@")) {
    const username = query.slice(1).toLowerCase();
    const matches = groups.filter(
      (group) => (group.username ?? "").toLowerCase() === username,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new CliUsageError(
        `Group query "${query}" is ambiguous. Candidates:\n` +
          candidateList(matches),
      );
    }
  }

  const exactTitles = groups.filter((group) => group.title === query);
  if (exactTitles.length === 1) return exactTitles[0];
  if (exactTitles.length > 1) {
    throw new CliUsageError(
      `Group query "${query}" is ambiguous. Candidates:\n` +
        candidateList(exactTitles),
    );
  }

  const titleMatches = groups.filter(
    (group) => group.title.toLowerCase() === query.toLowerCase(),
  );
  if (titleMatches.length === 1) return titleMatches[0];
  if (titleMatches.length > 1) {
    throw new CliUsageError(
      `Group query "${query}" is ambiguous. Candidates:\n` +
        candidateList(titleMatches),
    );
  }

  if (groups.length === 0) {
    throw new CliUsageError(
      `No group matches "${query}". No groups are available for this account.`,
    );
  }
  throw new CliUsageError(
    `No group matches "${query}". Candidates:\n${candidateList(groups)}`,
  );
}

async function loadConfigOrFail(deps: CliDeps): Promise<AppConfig> {
  try {
    return await (deps.loadConfig ?? defaultLoadConfig)();
  } catch (error) {
    throw new CliUsageError(
      `Could not load the configuration: ${errorMessage(error)}`,
    );
  }
}

async function loadCredentialsOrFail(
  deps: CliDeps,
): Promise<Credentials | null> {
  try {
    return await (deps.loadCredentials ?? defaultLoadCredentials)();
  } catch (error) {
    throw new CliUsageError(
      `Could not load Telegram credentials: ${errorMessage(error)} ` +
        "Run `t-pull` once to save them.",
    );
  }
}

async function loadResolvedProfile(
  args: ExportArgs,
  cwd: string,
): Promise<ResolvedProfile | undefined> {
  if (args.profile === undefined) return undefined;
  const path = resolveProfilesPath(args.profiles, cwd);
  try {
    const file = await loadProfilesFile(path);
    return resolveProfile(file, args.profile);
  } catch (error) {
    if (error instanceof ProfileError) {
      throw new CliUsageError(error.message);
    }
    throw new CliUsageError(
      `Could not load the profiles file: ${errorMessage(error)}`,
    );
  }
}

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

async function runExportCommand(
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

function formatGroupTable(groups: readonly GroupSummary[]): string {
  if (groups.length === 0) return "No groups found.\n";
  const rows = groups.map((group) => ({
    id: group.id,
    title: group.title,
    username: group.username ? `@${group.username}` : "",
    flags: [
      group.archived ? "archived" : undefined,
      group.isForum ? "forum" : undefined,
    ]
      .filter(Boolean)
      .join(","),
  }));
  const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
  const titleWidth = Math.max(5, ...rows.map((row) => row.title.length));
  const usernameWidth = Math.max(
    8,
    ...rows.map((row) => row.username.length),
  );
  const header =
    `${"ID".padEnd(idWidth)}  ${"TITLE".padEnd(titleWidth)}  ` +
    `${"USERNAME".padEnd(usernameWidth)}  FLAGS\n`;
  const body = rows
    .map(
      (row) =>
        `${row.id.padEnd(idWidth)}  ${row.title.padEnd(titleWidth)}  ` +
        `${row.username.padEnd(usernameWidth)}  ${row.flags}`,
    )
    .join("\n");
  return `${header}${body}\n`;
}

interface ProfileListRow {
  name: string;
  chat: string | null;
  output: string | null;
  format: string | null;
  mode: string;
  fast: boolean;
  redaction: string;
  redact_ids: string;
  media: string;
  media_types: string[];
  media_max_size: number;
  media_dir: string | null;
  preset: string;
  preset_rules: string | null;
  formatter: string | null;
  hash: string;
}

function formatProfileTable(rows: readonly ProfileListRow[]): string {
  if (rows.length === 0) return "No profiles found.\n";
  const widths = {
    name: Math.max(4, ...rows.map((row) => row.name.length)),
    chat: Math.max(4, ...rows.map((row) => (row.chat ?? "-").length)),
    format: Math.max(6, ...rows.map((row) => (row.format ?? "-").length)),
    mode: Math.max(4, ...rows.map((row) => row.mode.length)),
    fast: 4,
    redaction: Math.max(
      9,
      ...rows.map((row) => row.redaction.length),
    ),
    media: Math.max(5, ...rows.map((row) => row.media.length)),
    formatter: Math.max(
      9,
      ...rows.map((row) => (row.formatter ?? "-").length),
    ),
  };
  const header =
    `${"NAME".padEnd(widths.name)}  ${"CHAT".padEnd(widths.chat)}  ` +
    `${"FORMAT".padEnd(widths.format)}  ${"MODE".padEnd(widths.mode)}  ` +
    `${"FAST".padEnd(widths.fast)}  ` +
    `${"REDACTION".padEnd(widths.redaction)}  ` +
    `${"MEDIA".padEnd(widths.media)}  ` +
    `${"FORMATTER".padEnd(widths.formatter)}  OUTPUT\n`;
  const body = rows
    .map(
      (row) =>
        `${row.name.padEnd(widths.name)}  ` +
        `${(row.chat ?? "-").padEnd(widths.chat)}  ` +
        `${(row.format ?? "-").padEnd(widths.format)}  ` +
        `${row.mode.padEnd(widths.mode)}  ` +
        `${(row.fast ? "yes" : "-").padEnd(widths.fast)}  ` +
        `${row.redaction.padEnd(widths.redaction)}  ` +
        `${row.media.padEnd(widths.media)}  ` +
        `${(row.formatter ?? "-").padEnd(widths.formatter)}  ${row.output ?? "-"}`,
    )
    .join("\n");
  return `${header}${body}\n`;
}

async function runListChatsCommand(
  json: boolean,
  deps: CliDeps,
  stdout: CliWriter,
  stderr: CliWriter,
): Promise<number> {
  let service: TelegramService | undefined;
  try {
    const credentials = await loadCredentialsOrFail(deps);
    if (!credentials) {
      throw new CliUsageError(
        `Telegram API credentials are missing. ${CREDENTIAL_HINT}`,
      );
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

    if (json) {
      stdout.write(
        `${JSON.stringify(
          groups.map((group) => ({
            id: group.id,
            title: group.title,
            username: group.username ?? null,
            archived: group.archived,
            is_forum: group.isForum,
          })),
          null,
          2,
        )}\n`,
      );
    } else {
      // Stdout is reserved for machine-readable output. The human table goes
      // to stderr, like progress and diagnostics.
      stderr.write(formatGroupTable(groups));
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof CliFailure) {
      stderr.write(humanErrorText(error.human, error.partialPath));
      return error.exitCode;
    }
    const human = describeError(error);
    stderr.write(humanErrorText(human));
    return service === undefined ? EXIT_CONFIG : EXIT_PARTIAL;
  } finally {
    if (service) {
      try {
        await service.close();
      } catch {
        // Closing never changes the command outcome.
      }
    }
  }
}

async function runListTopicsCommand(
  chat: string,
  json: boolean,
  deps: CliDeps,
  stdout: CliWriter,
  stderr: CliWriter,
): Promise<number> {
  let service: TelegramService | undefined;
  try {
    const credentials = await loadCredentialsOrFail(deps);
    if (!credentials) {
      throw new CliUsageError(
        `Telegram API credentials are missing. ${CREDENTIAL_HINT}`,
      );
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

    const group = resolveChat(groups, chat);
    if (!group.isForum) {
      throw new CliUsageError(
        `"${group.title}" is not a forum group; it has no topics.`,
      );
    }

    let topics: TopicSummary[];
    try {
      topics = await service.topics(group);
    } catch (error) {
      throw classifyServiceError(error, "runtime");
    }

    if (json) {
      stdout.write(
        `${JSON.stringify(
          {
            chat_id: group.id,
            chat_title: group.title,
            username: group.username ?? null,
            is_forum: true,
            topics: topics.map((topic) => ({
              id: topic.id,
              title: topic.title,
              pinned: topic.pinned,
              closed: topic.closed,
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else if (topics.length === 0) {
      stderr.write("No topics found.\n");
    } else {
      stderr.write(
        `${topics
          .map(
            (topic) =>
              `${topic.id}\t${topic.title}` +
              (topic.pinned ? " [pinned]" : "") +
              (topic.closed ? " [closed]" : ""),
          )
          .join("\n")}\n`,
      );
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof CliFailure) {
      stderr.write(humanErrorText(error.human, error.partialPath));
      return error.exitCode;
    }
    const human = describeError(error);
    stderr.write(humanErrorText(human));
    return service === undefined ? EXIT_CONFIG : EXIT_PARTIAL;
  } finally {
    if (service) {
      try {
        await service.close();
      } catch {
        // Closing never changes the command outcome.
      }
    }
  }
}

async function runListProfilesCommand(
  json: boolean,
  profilesPath: string | undefined,
  stdout: CliWriter,
  stderr: CliWriter,
  cwd: string,
): Promise<number> {
  try {
    const path = resolveProfilesPath(profilesPath, cwd);
    let file: ProfilesFile;
    try {
      file = await loadProfilesFile(path);
    } catch (error) {
      // A profiles file that does not exist is an empty profile set for this
      // listing. --profile still reports it as a missing file.
      if (error instanceof ProfileError && error.reason === "missing") {
        file = emptyProfilesFile(path);
      } else {
        throw error;
      }
    }

    const rows: ProfileListRow[] = Object.values(file.profiles)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((profile) => ({
        name: profile.name,
        chat: profile.chat ?? null,
        output: profile.output ?? null,
        format: profile.format ?? null,
        mode:
          profile.incremental === true
            ? "incremental"
            : profile.resume === true
              ? "resume"
              : "full",
        fast: profile.fast === true,
        redaction:
          profile.redact === undefined || profile.redact === "none"
            ? "none"
            : profile.redact,
        redact_ids: profile.redactIds ?? "none",
        media: profile.media ?? "none",
        media_types: normalizeMediaTypes(
          profile.media ?? "none",
          profile.mediaTypes,
        ),
        media_max_size: profile.mediaMaxSize ?? DEFAULT_MEDIA_MAX_BYTES,
        media_dir: profile.mediaDir ?? null,
        preset: profile.preset ?? "none",
        preset_rules: profile.presetRules ?? null,
        formatter: profile.formatter?.module ?? null,
        hash: profileHash(profile),
      }));

    if (json) {
      stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    } else {
      stderr.write(formatProfileTable(rows));
    }
    return EXIT_SUCCESS;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    if (error instanceof ProfileError) {
      stderr.write(humanErrorText(usageHuman(error.message)));
      return EXIT_CONFIG;
    }
    stderr.write(`Error: ${errorMessage(error)}\n`);
    return 1;
  }
}

/**
 * Runs the headless CLI and returns a stable exit code. The caller (the
 * dist/headless.js wrapper) maps it to process.exitCode.
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();

  try {
    const [command, ...rest] = argv;

    if (command === undefined) {
      stderr.write(helpText());
      return EXIT_CONFIG;
    }
    if (command === "--help" || command === "-h") {
      stdout.write(helpText());
      return EXIT_SUCCESS;
    }
    if (command === "--version" || command === "-v") {
      stdout.write(`${readVersion()}\n`);
      return EXIT_SUCCESS;
    }

    if (command === "push") {
      const parsed = parsePushCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(pushHelpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runPushCommand(parsed.args, stdout, stderr, {
        cwd,
        ...(deps.env === undefined ? {} : { env: deps.env }),
      });
    }

    if (command === "export") {
      const parsed = parseExportCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runExportCommand(parsed.args, deps, stdout, stderr, cwd);
    }

    if (command === "list-chats") {
      const parsed = parseListChatsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListChatsCommand(parsed.json, deps, stdout, stderr);
    }

    if (command === "list-topics") {
      const parsed = parseListTopicsCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListTopicsCommand(
        parsed.chat,
        parsed.json,
        deps,
        stdout,
        stderr,
      );
    }

    if (command === "list-profiles") {
      const parsed = parseListProfilesCommand(rest);
      if (parsed.kind === "help") {
        stdout.write(helpText());
        return EXIT_SUCCESS;
      }
      if (parsed.kind === "version") {
        stdout.write(`${readVersion()}\n`);
        return EXIT_SUCCESS;
      }
      return await runListProfilesCommand(
        parsed.json,
        parsed.profiles,
        stdout,
        stderr,
        cwd,
      );
    }

    throw new CliUsageError(
      `Unknown command: ${command}. Expected "export", "push", "list-chats", ` +
        `"list-topics" or "list-profiles".`,
    );
  } catch (error) {
    if (error instanceof CliUsageError) {
      const reporter = new Reporter(
        argv.includes("--json-logs") ? "json" : "human",
        false,
        stderr,
      );
      reporter.error(usageHuman(error.message), EXIT_CONFIG);
      return EXIT_CONFIG;
    }
    const message = errorMessage(error);
    stderr.write(`Unexpected error: ${message}\n`);
    return 1;
  }
}
