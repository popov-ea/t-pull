import type { Dialog } from "teleproto/tl/custom/dialog";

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

export type ExportFormat = "jsonl" | "transcript" | "markdown" | "toon" | "sqlite";
export type Compression = "none" | "zstd";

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
    key: "jsonl",
    label: "JSONL",
    extension: ".jsonl",
    summary: "One JSON object per line",
    bestFor: "Pipelines and compatibility",
    description:
      "Streamable and universally parseable. Best for scripts, chunking and re-processing. Unavailable metadata fields are omitted from each line.",
  },
  {
    key: "transcript",
    label: "Transcript",
    extension: ".txt",
    summary: "Compact text chat log",
    bestFor: "LLM context with low token cost",
    description:
      "Keeps sender and time with minimal punctuation and no repeated keys. Best for feeding a whole conversation to an LLM.",
  },
  {
    key: "markdown",
    label: "Markdown",
    extension: ".md",
    summary: "Readable chat transcript",
    bestFor: "Reading and sharing",
    description:
      "Bold sender names, dates and one block per message. Best for humans and chat-style prompts; slightly more tokens than Transcript.",
  },
  {
    key: "toon",
    label: "TOON",
    extension: ".toon",
    summary: "Compact structured format",
    bestFor: "Structured LLM input",
    description:
      "Keeps fields like id, date and sender but usually uses fewer tokens than JSON. Best when an LLM must extract structure from the export.",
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

export const DEFAULT_FORMAT: ExportFormat = "jsonl";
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
  return FORMAT_OPTIONS.find((option) => option.key === format) ?? FORMAT_OPTIONS[0];
}

export function compressionLabel(compression: Compression): string {
  return compression === "zstd" ? "Zstandard" : "None";
}

export function outputExtension(format: ExportFormat, compression: Compression): string {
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
  durationMs: number;
  path: string;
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
  estimatedTotal?: number;
}

export type ExportPhase = "preparing" | "exporting" | "finalizing";

export type ExportEvent =
  | { type: "phase"; phase: ExportPhase }
  | { type: "progress"; progress: ExportProgress };

export interface HumanError {
  message: string;
  hint?: string;
  code?: string;
  fatalAuth: boolean;
}

export type ExportOutcome =
  | { status: "done"; result: ExportResult }
  | { status: "cancelled"; partialPath: string; progress: ExportProgress }
  | { status: "error"; error: HumanError; partialPath?: string };

export interface AppConfig {
  outputDir: string;
  fields: Field[];
  format: ExportFormat;
  compression: Compression;
}

export interface Credentials {
  apiId: number;
  apiHash: string;
}
