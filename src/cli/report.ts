import { readFileSync } from "node:fs";
import { describeError } from "../core/errors.js";
import { formatBytes, formatDuration } from "../core/format.js";
import type { TelegramService } from "../core/telegram.js";
import {
  formatTokens,
  type AppConfig,
  type Credentials,
  type ExportPhase,
  type ExportProgress,
  type ExportResult,
  type HumanError,
} from "../core/types.js";
import { CLI_NAME } from "./args.js";

export const EXIT_SUCCESS = 0;
export const EXIT_CONFIG = 2;
export const EXIT_AUTH = 3;
export const EXIT_FLOOD = 4;
export const EXIT_PARTIAL = 5;

export const CREDENTIAL_HINT =
  "Set TELEGRAM_API_ID and TELEGRAM_API_HASH, or run `t-pull` " +
  "once to save credentials.";
export const AUTH_HINT =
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

export class CliFailure extends Error {
  constructor(
    readonly exitCode: number,
    readonly human: HumanError,
    readonly partialPath?: string,
  ) {
    super(human.message);
    this.name = "CliFailure";
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readVersion(): string {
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

export function helpText(): string {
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
detected, so points for removed source messages remain; --recreate rebuilds
the collection. Run \`${CLI_NAME} push --help\` for flags and environment.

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

export function usageHuman(message: string): HumanError {
  return {
    message,
    hint: `Run \`${CLI_NAME} --help\` for usage.`,
    fatalAuth: false,
  };
}

export function isFloodWait(human: HumanError): boolean {
  return /FLOOD_WAIT_\d+/.test(`${human.code ?? ""} ${human.message}`);
}

function isCredentialError(human: HumanError): boolean {
  return (
    human.code === "API_ID_INVALID" ||
    human.code === "API_HASH_INVALID" ||
    human.code === "API_ID_PUBLISHED_FLOOD"
  );
}

export function classifyServiceError(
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

export function humanErrorText(human: HumanError, partialPath?: string): string {
  let text = `Error: ${human.message}\n`;
  if (human.code) text += `Code: ${human.code}\n`;
  if (human.hint) text += `Hint: ${human.hint}\n`;
  if (partialPath) text += `Partial export kept: ${partialPath}\n`;
  return text;
}

type ReporterMode = "human" | "json";

export class Reporter {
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
