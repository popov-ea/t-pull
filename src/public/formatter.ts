/**
 * Public formatter plugin API, version 1.
 *
 * This module is the documented contract for third-party formatters. It is
 * published as the `telegram-export/formatter` subpath and deliberately has no
 * runtime dependency on the exporter internals, teleproto or mutable state:
 * everything here is data, a type, or the identity helper below.
 *
 * Plugins run with full trust: `create()` and every instance method execute as
 * arbitrary local code inside the exporter process. Only install formatter
 * modules you would run yourself.
 */

/** The only formatter plugin API version supported by this package. */
export const FORMATTER_API_VERSION = 1 as const;

export type FormatterApiVersion = typeof FORMATTER_API_VERSION;

/** Metadata fields selected for the export. Plugin exports force all of them. */
export type PluginField =
  | "id"
  | "date"
  | "sender_id"
  | "sender_name"
  | "reply_to_id"
  | "edited_at";

/** Plugin exports always use nested threading. */
export type PluginThreadingMode = "flat" | "nested" | "both";

/** Media attachment already downloaded next to the export. */
export interface NormalizedMedia {
  type: string;
  path: string;
  size: number;
  mime: string;
  sha256: string;
}

/**
 * A plain, stable view of one exported message. The exporter has already
 * applied redaction, media downloading and threading before this object is
 * built, so `text`, the sender fields and the thread fields contain exactly
 * what the built-in formats would write.
 */
export interface NormalizedMessage {
  /** Raw Telegram message id. Message ids stay numeric even when ids are redacted. */
  id: number;
  /** UTC timestamp in ISO 8601 format. */
  date: string;
  text: string;
  senderId?: string;
  senderName?: string;
  /** Parent message id. `null` for a root message when threading is nested. */
  replyToId?: number | null;
  /** Whether the parent is part of this export. `null` when unknown. */
  replyToExported?: boolean | null;
  /** Root of the thread. `null` for a root message when available. */
  threadRootId?: number | null;
  /** UTC timestamp of the last edit, when Telegram reports one. */
  editedAt?: string;
  /** Present only when a media file was downloaded for this message. */
  media?: NormalizedMedia;
}

/**
 * Public export settings. Plugin runs are single-file text exports: format is
 * always "plugin", compression is always "none" and chunking is always off.
 */
export interface PluginOutputSettings {
  fields: PluginField[];
  threading: PluginThreadingMode;
  compression: "none";
  chunking: { enabled: false };
  range: {
    since: string | null;
    until: string | null;
    limit: number | null;
  };
  format: "plugin";
  /** Present when media downloading is enabled. */
  media?: {
    mode: "photos" | "all";
    types: string[];
    maxBytes: number;
    dir: string;
  };
  /** Present when redaction is enabled. The replacement map is never exposed. */
  redaction?: {
    mode: string;
    ids: string;
  };
}

/**
 * Per-run context handed to `create()`. `write` appends text to the partial
 * output; the exporter tracks bytes and tokens and renames the file into place
 * only after `finalize()` succeeds. `outputPath` is the partial file and
 * `finalPath` is the path it will have after a successful export.
 */
export interface FormatterContextV1 {
  apiVersion: 1;
  exportId: string;
  outputPath: string;
  finalPath: string;
  settings: PluginOutputSettings;
  write(text: string): Promise<void>;
  countTokens(text: string): number;
}

/**
 * A formatter instance. `init` and `abort` are optional; `onBatch` and
 * `finalize` are required. Messages arrive in source order.
 */
export interface FormatterInstanceV1 {
  init?(): void | Promise<void>;
  onBatch(messages: NormalizedMessage[]): void | Promise<void>;
  finalize(): void | Promise<void>;
  abort?(): void | Promise<void>;
}

/** A formatter plugin as imported by the exporter. */
export interface FormatterPluginV1 {
  apiVersion: 1;
  name: string;
  create(context: FormatterContextV1, options?: unknown): FormatterInstanceV1;
}

/**
 * Identity helper for typing a plugin definition. It does not register
 * anything; the exporter loads the module explicitly.
 */
export function defineFormatter(
  plugin: FormatterPluginV1,
): FormatterPluginV1 {
  return plugin;
}
