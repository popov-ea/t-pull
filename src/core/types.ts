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
  fields: Field[];
  since?: string;
  until?: string;
  limit?: number;
  output: string;
  overwrite: boolean;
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
}

export interface Credentials {
  apiId: number;
  apiHash: string;
}
