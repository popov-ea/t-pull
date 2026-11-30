import type { Dialog } from "teleproto/tl/custom/dialog";
import type { MediaSettings } from "./media.js";
import type { PluginSettings } from "./plugins.js";
import type { PresetSettings } from "./presets.js";
import type {
  RedactionIdMode,
  RedactionMode,
  RedactionSettings,
} from "./redaction.js";

export type {
  RedactionIdMode,
  RedactionMode,
  RedactionProvenance,
  RedactionSettings,
} from "./redaction.js";

export type OutputRecord = Record<
  string,
  string | number | boolean | null | undefined
>;

export type Field =
  | "id"
  | "date"
  | "sender_id"
  | "sender_name"
  | "reply_to_id"
  | "edited_at";

export const FIELD_OPTIONS: ReadonlyArray<{
  key: Field;
  label: string;
  description: string;
}> = [
  { key: "id", label: "Message ID", description: "Telegram message identifier" },
  { key: "date", label: "Date", description: "UTC timestamp in ISO 8601 format" },
  { key: "sender_id", label: "Sender ID", description: "Telegram user or channel identifier" },
  { key: "sender_name", label: "Sender name", description: "Display name when Telegram provides it" },
  { key: "reply_to_id", label: "Reply target", description: "ID of the message this one replies to" },
  { key: "edited_at", label: "Edited at", description: "UTC timestamp of the last edit" },
];

export const ALL_FIELDS: Field[] = FIELD_OPTIONS.map((option) => option.key);

export type ExportFormat = "toon" | "jsonl" | "markdown" | "sqlite" | "plugin";
export type Compression = "none" | "zstd";
export type ThreadingMode = "flat" | "nested" | "both";

export const DEFAULT_THREADING: ThreadingMode = "flat";

export interface ThreadingOption {
  key: ThreadingMode;
  label: string;
  summary: string;
  description: string;
}

export const THREADING_OPTIONS: ReadonlyArray<ThreadingOption> = [
  {
    key: "flat",
    label: "Flat",
    summary: "No thread metadata",
    description:
      "Current behavior. Messages stay in chronological order and no automatic thread fields are added. reply_to_id appears only when Reply target is selected in Fields.",
  },
  {
    key: "nested",
    label: "Nested",
    summary: "Thread fields and parent quotes",
    description:
      "Adds reply_to_id, reply_to_exported and thread_root_id after the selected fields. Markdown quotes the immediate parent instead of adding a Replying to line.",
  },
  {
    key: "both",
    label: "Both",
    summary: "Thread fields, reply line and quotes",
    description:
      "Adds the same automatic fields and keeps the Replying to line in Markdown alongside the quoted immediate parent.",
  },
];

export function threadingLabel(mode: ThreadingMode): string {
  return (
    THREADING_OPTIONS.find((option) => option.key === mode)?.label ?? "Flat"
  );
}

export interface ParentPreview {
  id: number;
  text: string;
  date?: string;
  senderName?: string;
}

export interface ThreadInfo {
  replyToId: number | null;
  replyToExported: boolean | null;
  threadRootId: number;
  parent?: ParentPreview;
}

export type TokenProfile = "o200k" | "cl100k" | "claude" | "gemini" | "generic";
export type TokenAccuracy = "exact" | "approximate";

export interface TokenProfileOption {
  key: TokenProfile;
  label: string;
  tokenizer: string;
  accuracy: TokenAccuracy;
  defaultMargin: number;
  description: string;
}

export const TOKEN_PROFILE_OPTIONS: ReadonlyArray<TokenProfileOption> = [
  {
    key: "o200k",
    label: "OpenAI o200k",
    tokenizer: "o200k_base",
    accuracy: "exact",
    defaultMargin: 0,
    description:
      "Exact for GPT-4o and GPT-4.1. A good default for modern OpenAI models.",
  },
  {
    key: "cl100k",
    label: "OpenAI cl100k",
    tokenizer: "cl100k_base",
    accuracy: "exact",
    defaultMargin: 0,
    description: "Exact for GPT-4 and GPT-3.5.",
  },
  {
    key: "claude",
    label: "Claude (approx.)",
    tokenizer: "cl100k_base",
    accuracy: "approximate",
    defaultMargin: 10,
    description:
      "Approximate Claude budgeting using the cl100k tokenizer plus a safety margin.",
  },
  {
    key: "gemini",
    label: "Gemini (approx.)",
    tokenizer: "cl100k_base",
    accuracy: "approximate",
    defaultMargin: 10,
    description:
      "Approximate Gemini budgeting using the cl100k tokenizer plus a safety margin.",
  },
  {
    key: "generic",
    label: "Generic estimate",
    tokenizer: "generic",
    accuracy: "approximate",
    defaultMargin: 10,
    description:
      "Fast character-based estimate, conservative for non-Latin text. No model-specific tokenizer.",
  },
];

export const DEFAULT_TOKEN_PROFILE: TokenProfile = "o200k";

export interface ChunkingSettings {
  enabled: boolean;
  budget: number;
  tokenProfile: TokenProfile;
  safetyMargin: number;
  overlapMessages: number;
}

export const DEFAULT_CHUNKING: ChunkingSettings = {
  enabled: false,
  budget: 8192,
  tokenProfile: DEFAULT_TOKEN_PROFILE,
  safetyMargin: 0,
  overlapMessages: 2,
};

export const CHUNK_BUDGET_PRESETS = [4096, 8192, 16384, 32768, 65536, 131072];
export const SAFETY_MARGIN_PRESETS = [0, 5, 10, 15, 20];
export const OVERLAP_PRESETS = [0, 1, 2, 3, 5, 10];

export function tokenProfileOption(profile: TokenProfile): TokenProfileOption {
  return (
    TOKEN_PROFILE_OPTIONS.find((option) => option.key === profile) ??
    TOKEN_PROFILE_OPTIONS[0]
  );
}

export function tokenProfileLabel(profile: TokenProfile): string {
  return tokenProfileOption(profile).label;
}

export function formatTokens(count: number): string {
  return count.toLocaleString("en-US");
}

export interface FormatOption {
  key: ExportFormat;
  label: string;
  extension: string;
  summary: string;
  bestFor: string;
  description: string;
}

export const FORMAT_OPTIONS: ReadonlyArray<FormatOption> = [
  {
    key: "toon",
    label: "TOON",
    extension: ".toon",
    summary: "Compact structured format",
    bestFor: "Structured LLM input",
    description:
      "Keeps fields like id, date and sender but usually uses fewer tokens than JSON. Best when an LLM must extract structure from the export. Recommended default.",
  },
  {
    key: "jsonl",
    label: "JSONL",
    extension: ".jsonl",
    summary: "One JSON object per line",
    bestFor: "Pipelines and compatibility",
    description:
      "Streamable and universally parseable. Best for scripts, chunking and re-processing. Unavailable metadata fields are omitted from each line.",
  },
  {
    key: "markdown",
    label: "Markdown",
    extension: ".md",
    summary: "Readable chat transcript",
    bestFor: "Reading and sharing",
    description:
      "Bold sender names, dates and one block per message. Best for humans and chat-style prompts.",
  },
  {
    key: "sqlite",
    label: "SQLite",
    extension: ".sqlite",
    summary: "Searchable single-file database",
    bestFor: "Search, RAG and analysis",
    description:
      "Stores messages in a table with a full-text index. Best for browsing, filtering and retrieval with SQL. Compression is not applied.",
  },
];

export const DEFAULT_FORMAT: ExportFormat = "toon";
export const DEFAULT_COMPRESSION: Compression = "none";

export const COMPRESSION_OPTIONS: ReadonlyArray<{
  key: Compression;
  label: string;
  description: string;
}> = [
  {
    key: "none",
    label: "None",
    description: "Write the selected format as-is.",
  },
  {
    key: "zstd",
    label: "Zstandard",
    description:
      "Compress text output with zstd. Much smaller files; unpack with `zstd -d` before reading. Not applied to SQLite.",
  },
];

export function formatOption(format: ExportFormat): FormatOption {
  if (format === "plugin") {
    // Plugin output is a custom format. The synthetic option is never shown in
    // the Format screen and `--format plugin` is rejected: FORMAT_OPTIONS keeps
    // exactly the four built-in formats.
    return {
      key: "plugin",
      label: "Plugin",
      extension: "",
      summary: "Custom formatter plugin",
      bestFor: "Custom pipelines",
      description:
        "Written by a formatter plugin. Single file, uncompressed text; chunking, resume and incremental mode are not available.",
    };
  }
  return FORMAT_OPTIONS.find((option) => option.key === format) ?? FORMAT_OPTIONS[0];
}

export function compressionLabel(compression: Compression): string {
  return compression === "zstd" ? "Zstandard" : "None";
}

export function outputExtension(format: ExportFormat, compression: Compression): string {
  if (format === "plugin") return "";
  const base = formatOption(format).extension;
  return compression === "zstd" && format !== "sqlite" ? `${base}.zst` : base;
}

export interface Account {
  id: string;
  name: string;
  username?: string;
  phone?: string;
}

export interface GroupSummary {
  id: string;
  title: string;
  username?: string;
  archived: boolean;
  isForum: boolean;
  dialog: Dialog;
}

export interface TopicSummary {
  id: number;
  title: string;
  pinned: boolean;
  closed: boolean;
}

export interface ExportProgress {
  written: number;
  total?: number;
  bytes: number;
  tokens?: number;
  chunks?: number;
  /** Present only when media downloading is enabled. */
  mediaFiles?: number;
  mediaBytes?: number;
  elapsedMs: number;
  firstDate?: string;
  lastDate?: string;
  lastText?: string;
  lastSender?: string;
}

export interface ExportResult {
  count: number;
  firstDate?: string;
  lastDate?: string;
  bytes: number;
  tokens?: number;
  chunks?: number;
  /** Unique media files downloaded or reused by this run. */
  mediaFiles?: number;
  mediaBytes?: number;
  durationMs: number;
  path: string;
  /** Messages added by this run. Equal to count for non-incremental runs. */
  added?: number;
  mode?: "full" | "incremental";
  /** Export id of the state row created for this run. */
  exportId?: string;
  skippedEdits?: number;
  warnings?: string[];
  /** Human name of the formatter plugin, present only for plugin exports. */
  pluginName?: string;
  /**
   * True when the run used the optional fast fetch strategy. It is a fetch
   * strategy only: the output and its identity are identical to a normal run.
   */
  fast?: boolean;
}

export interface ExportRange {
  since?: string;
  until?: string;
  limit?: number;
}

export interface ExportSettings {
  group: GroupSummary;
  topicId: number | null;
  topicLabel?: string;
  fields: Field[];
  since?: string;
  until?: string;
  limit?: number;
  output: string;
  overwrite: boolean;
  format: ExportFormat;
  compression: Compression;
  threading: ThreadingMode;
  chunking: ChunkingSettings;
  chunkIndex?: number;
  estimatedTotal?: number;
  redaction?: RedactionSettings;
  media?: MediaSettings;
  /**
   * Structured extraction preset. When set the export is a single-file JSONL
   * dataset, never chunked, and resume/incremental are not supported.
   */
  preset?: PresetSettings;
  /**
   * Formatter plugin. When set the export is a single-file text output written
   * by the plugin, never chunked or compressed, and resume/incremental are not
   * supported.
   */
  plugin?: PluginSettings;
}

export type ExportPhase = "preparing" | "fetching" | "exporting" | "finalizing";

export type ExportEvent =
  | { type: "phase"; phase: ExportPhase }
  | { type: "warning"; message: string }
  | { type: "progress"; progress: ExportProgress };

export interface HumanError {
  message: string;
  hint?: string;
  code?: string;
  fatalAuth: boolean;
}

export interface AppConfig {
  outputDir: string;
  fields: Field[];
  format: ExportFormat;
  compression: Compression;
  threading: ThreadingMode;
  chunking: ChunkingSettings;
}

export type PartialKind = "file" | "directory";

export type ExportOutcome =
  | { status: "done"; result: ExportResult }
  | {
      status: "cancelled";
      partialPath: string;
      partialKind?: PartialKind;
      progress: ExportProgress;
    }
  | {
      status: "error";
      error: HumanError;
      partialPath?: string;
      partialKind?: PartialKind;
    };

export type ExportManifestStatus = "complete" | "partial";

export interface ChunkManifestEntry {
  chunk_id: string;
  index: number;
  file: string;
  bytes: number;
  uncompressed_bytes: number;
  tokens: number;
  messages: number;
  new_messages: number;
  overlap_messages: number;
  overlap_message_ids: number[];
  first_message_id?: number;
  first_new_message_id?: number;
  last_message_id?: number;
  first_date?: string;
  last_date?: string;
  oversized: boolean;
  over_budget: boolean;
  sha256: string;
}

export interface ExportManifest {
  schema_version: 1;
  export_id?: string;
  profile_name?: string;
  profile_hash?: string;
  media_mode?: "photos" | "all";
  media_dir?: string;
  media_files?: number;
  media_bytes?: number;
  redaction?: {
    mode: RedactionMode;
    ids: RedactionIdMode;
    map_hash: string | null;
  };
  status: ExportManifestStatus;
  export: {
    group_id: string;
    group_title: string;
    topic_id: number | null;
    topic_label: string;
    exported_at: string;
    fields: Field[];
  };
  format: ExportFormat;
  compression: Compression;
  threading: ThreadingMode;
  chunking: {
    enabled: true;
    budget: number;
    effective_budget: number;
    token_profile: TokenProfile;
    tokenizer: string;
    token_estimation: TokenAccuracy;
    safety_margin: number;
    overlap_messages: number;
  };
  totals: {
    messages: number;
    tokens: number;
    bytes: number;
    chunks: number;
    overlap_messages: number;
  };
  chunks: ChunkManifestEntry[];
}

export interface Credentials {
  apiId: number;
  apiHash: string;
}
