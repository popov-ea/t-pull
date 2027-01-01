import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import type { Api } from "teleproto";
import { CONFIG_DIR, envValue } from "./config.js";
import type { PresetName } from "./presets.js";
import type { RedactionIdMode, RedactionMode } from "./redaction.js";
import { OUTPUT_SCHEMA_VERSION, STATE_SCHEMA_VERSION } from "./schema.js";
import {
  DEFAULT_THREADING,
  type Compression,
  type ExportFormat,
  type ThreadingMode,
} from "./types.js";

export { STATE_SCHEMA_VERSION, OUTPUT_SCHEMA_VERSION };

export const DEFAULT_STATE_DB_PATH = join(CONFIG_DIR, "state.sqlite");

const MCP_JOBS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS mcp_jobs (
    job_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('export', 'push')),
    status TEXT NOT NULL CHECK (
      status IN ('queued', 'running', 'complete', 'failed', 'cancelled', 'interrupted')
    ),
    args_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    progress_json TEXT NOT NULL,
    warnings_json TEXT NOT NULL,
    error TEXT,
    hint TEXT,
    exit_code INTEGER,
    result_json TEXT,
    active_export_updated INTEGER,
    active_export_error TEXT,
    cli_pid INTEGER,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mcp_jobs_updated_at_idx ON mcp_jobs(updated_at);
`;

export function resolveStateDbPath(): string {
  const configured = envValue("T_PULL_STATE_DB")?.trim();
  return configured ? resolve(configured) : DEFAULT_STATE_DB_PATH;
}

export type StateExportStatus =
  | "running"
  | "complete"
  | "cancelled"
  | "failed"
  | "abandoned";

export type ExportMode = "full" | "incremental";

export interface CreateExportInput {
  exportId?: string;
  chatId: string;
  chatTitle: string;
  topicId: number | null;
  outputPath: string;
  format: ExportFormat;
  threading: ThreadingMode;
  compression: Compression;
  chunkingEnabled: boolean;
  fieldSetHash: string;
  settingsHash: string;
  mode?: ExportMode;
  /** Provenance of the profile used to produce this export, when any. */
  profileName?: string | null;
  profileHash?: string | null;
  redaction?: RedactionMode;
  redactIds?: RedactionIdMode;
  /** Hash of the redaction map as loaded, before the run adds more values. */
  redactionsHash?: string | null;
  mediaMode?: "none" | "photos" | "all";
  mediaFiles?: number;
  mediaBytes?: number;
  /** Structured extraction preset used by this run. */
  preset?: PresetName | "none";
  /** Hash of the effective preset rules; null when no preset is selected. */
  presetRulesHash?: string | null;
  schemaVersion?: number;
  startedAt?: string;
}

export interface ExportStateRecord {
  readonly id: number;
  readonly exportId: string;
  readonly chatId: string;
  readonly chatTitle: string;
  readonly topicId: number | null;
  readonly outputPath: string;
  readonly format: ExportFormat;
  readonly threading: ThreadingMode;
  readonly compression: Compression;
  readonly chunkingEnabled: boolean;
  readonly fieldSetHash: string;
  readonly settingsHash: string;
  readonly mode: ExportMode;
  readonly profileName: string | null;
  readonly profileHash: string | null;
  readonly redaction: RedactionMode;
  readonly redactIds: RedactionIdMode;
  readonly redactionsHash: string | null;
  readonly mediaMode: "none" | "photos" | "all";
  readonly mediaFiles: number;
  readonly mediaBytes: number;
  readonly preset: PresetName | "none";
  readonly presetRulesHash: string | null;
  readonly schemaVersion: number;
  readonly status: StateExportStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly firstMessageDate: string | null;
  readonly lastMessageId: number | null;
  readonly lastMessageDate: string | null;
  readonly messageCount: number;
  readonly bytes: number;
  readonly tokens: number;
  readonly chunkManifestPath: string | null;
  readonly error: string | null;
}

export interface IncompleteExportQuery {
  chatId?: string;
  outputPath?: string;
  exportId?: string;
  settingsHash?: string;
}

export interface CompletedExportQuery {
  chatId: string;
  outputPath: string;
  settingsHash: string;
  topicId: number | null;
}

export interface ExportProgressUpdate {
  firstMessageDate?: string | null;
  lastMessageId?: number | null;
  lastMessageDate?: string | null;
  messageCount?: number;
  bytes?: number;
  tokens?: number;
  mediaFiles?: number;
  mediaBytes?: number;
}

export interface ExportedMessage {
  id: number;
  contentHash: string;
}

export interface CompleteExportInput {
  chunkManifestPath?: string | null;
  messageCount: number;
  bytes: number;
  tokens: number;
  firstMessageDate?: string | null;
  lastMessageId?: number | null;
  lastMessageDate?: string | null;
  mediaFiles?: number;
  mediaBytes?: number;
}

export interface SettingsHashInput {
  fields: readonly string[];
  format: string;
  threading?: string;
  compression: string;
  chunking: {
    enabled: boolean;
    budget: number;
    tokenProfile: string;
    safetyMargin: number;
    overlapMessages: number;
  };
  since?: string | null;
  until?: string | null;
  limit?: number | null;
  redaction?: { mode: string; ids: string } | null;
  media?: {
    mode: "none" | "photos" | "all";
    types: readonly string[];
    maxBytes: number;
    dir?: string | null;
  } | null;
  /**
   * Structured extraction preset. It changes the output meaning completely,
   * so it is part of the export identity only when selected.
   */
  preset?: { name: string; rulesHash: string } | null;
  /**
   * Formatter plugin. It defines the output format and may change the bytes,
   * so it is part of the export identity only when selected. Only the options
   * hash is used; options themselves may contain secrets.
   */
  plugin?: {
    name: string;
    apiVersion: number;
    optionsHash: string;
    moduleHash?: string | null;
  } | null;
}

export interface ContentHashInput {
  id: number;
  date: number | string;
  text?: string | null;
  replyToId?: number | null;
  editedAt?: number | string | null;
  senderId?: string | number | bigint | { toString(): string } | null;
}

interface ExportRow {
  id: number;
  export_id: string;
  chat_id: string;
  chat_title: string;
  topic_id: number | null;
  output_path: string;
  format: string;
  threading: string;
  compression: string;
  chunking_enabled: number;
  field_set_hash: string;
  settings_hash: string;
  mode: string;
  profile_name: string | null;
  profile_hash: string | null;
  redaction: string;
  redact_ids: string;
  redactions_hash: string | null;
  media_mode: string;
  media_files: number;
  media_bytes: number;
  preset: string;
  preset_rules_hash: string | null;
  schema_version: number;
  status: string;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  first_message_date: string | null;
  last_message_id: number | null;
  last_message_date: string | null;
  message_count: number;
  bytes: number;
  tokens: number;
  chunk_manifest_path: string | null;
  error: string | null;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashFieldSet(fields: readonly string[]): string {
  return sha256(JSON.stringify([...new Set(fields)].sort()));
}

// Canonical hash of the settings that determine the exported content. The
// output path and chat identify an export but are not part of this hash.
export function hashSettings(settings: SettingsHashInput): string {
  const canonical: Record<string, unknown> = {
    fields: [...new Set(settings.fields)].sort(),
    format: settings.format,
    threading: settings.threading ?? DEFAULT_THREADING,
    compression: settings.compression,
    chunking: {
      enabled: settings.chunking.enabled,
      budget: settings.chunking.budget,
      token_profile: settings.chunking.tokenProfile,
      safety_margin: settings.chunking.safetyMargin,
      overlap_messages: settings.chunking.overlapMessages,
    },
    range: {
      since: settings.since ?? null,
      until: settings.until ?? null,
      limit: settings.limit ?? null,
    },
  };
  // Redaction changes the output bytes, so it is part of the export identity
  // only when it is enabled. A non-redacted export keeps its historical hash
  // and stays compatible with existing state rows and resume plans.
  if (
    settings.redaction &&
    (settings.redaction.mode !== "none" ||
      settings.redaction.ids !== "none")
  ) {
    canonical.redaction = {
      mode: settings.redaction.mode,
      ids: settings.redaction.ids,
    };
  }
  // Media changes both the message rows and the files next to the output. It
  // is part of the identity only when enabled, so historical hashes and
  // text-only outputs stay compatible.
  if (settings.media && settings.media.mode !== "none") {
    canonical.media = {
      mode: settings.media.mode,
      types: [...new Set(settings.media.types)].sort(),
      max_bytes: settings.media.maxBytes,
      dir: settings.media.dir ?? null,
    };
  }
  // A preset replaces the output with an extracted dataset. It participates in
  // the identity only when selected, so historical and non-preset hashes stay
  // unchanged.
  if (settings.preset) {
    canonical.preset = {
      name: settings.preset.name,
      rules_hash: settings.preset.rulesHash,
    };
  }
  // A formatter plugin replaces the output writer. The plugin name, API
  // version and options hash identify it; options are never hashed directly
  // and never persisted.
  if (settings.plugin) {
    canonical.plugin = {
      name: settings.plugin.name,
      api_version: settings.plugin.apiVersion,
      options_hash: settings.plugin.optionsHash,
      ...(settings.plugin.moduleHash
        ? { module_hash: settings.plugin.moduleHash }
        : {}),
    };
  }
  return sha256(JSON.stringify(canonical));
}

function normalizeDate(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return new Date(value * 1000).toISOString();
  return value;
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\r\n?/g, "\n");
}

// Stable hash of the message itself, independent of the selected output fields.
export function messageContentHash(input: ContentHashInput): string {
  const canonical = {
    id: input.id,
    date: normalizeDate(input.date),
    text: normalizeText(input.text),
    reply_to_id: input.replyToId ?? null,
    edited_at: normalizeDate(input.editedAt),
    sender_id:
      input.senderId === null || input.senderId === undefined
        ? null
        : String(input.senderId),
  };
  return sha256(JSON.stringify(canonical));
}

export function contentHashForMessage(message: Api.Message): string {
  return messageContentHash({
    id: message.id,
    date: message.date,
    text: message.message,
    replyToId: message.replyToMsgId ?? null,
    editedAt: message.editDate ?? null,
    senderId: message.senderId ?? null,
  });
}

export interface McpJobRow {
  job_id: string;
  kind: string;
  status: string;
  args_hash: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  progress_json: string;
  warnings_json: string;
  error: string | null;
  hint: string | null;
  exit_code: number | null;
  result_json: string | null;
  active_export_updated: number | null;
  active_export_error: string | null;
  cli_pid: number | null;
  updated_at: string;
}

export class StateStore {
  readonly path: string;
  private readonly db: Database.Database;
  private closed = false;

  constructor(path: string = resolveStateDbPath()) {
    this.path = path;

    const directory = dirname(path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (directory === CONFIG_DIR) chmodSync(directory, 0o700);

    const db = new Database(path);
    this.db = db;
    try {
      // DELETE keeps the state database a single self-contained file. State
      // writes are small, so WAL is unnecessary here.
      db.pragma("journal_mode = DELETE");
      db.pragma("synchronous = NORMAL");
      db.pragma("busy_timeout = 5000");
      chmodSync(path, 0o600);

      const version = db.pragma("user_version", { simple: true }) as number;
      if (version > STATE_SCHEMA_VERSION) {
        throw new Error(
          `State database schema version ${version} is newer than supported version ` +
            `${STATE_SCHEMA_VERSION}: ${path}`,
        );
      }
      if (version === 0) {
        this.initializeSchema();
      } else if (version < STATE_SCHEMA_VERSION) {
        this.migrateSchema(version);
      } else {
        this.verifySchema();
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private initializeSchema(): void {
    const initialize = this.db.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS exports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          export_id TEXT NOT NULL UNIQUE,
          chat_id TEXT NOT NULL,
          chat_title TEXT NOT NULL,
          topic_id INTEGER,
          output_path TEXT NOT NULL,
          format TEXT NOT NULL,
          threading TEXT NOT NULL,
          compression TEXT NOT NULL,
          chunking_enabled INTEGER NOT NULL,
          field_set_hash TEXT NOT NULL,
          settings_hash TEXT NOT NULL,
          mode TEXT NOT NULL DEFAULT 'full',
          profile_name TEXT,
          profile_hash TEXT,
          redaction TEXT NOT NULL DEFAULT 'none',
          redact_ids TEXT NOT NULL DEFAULT 'none',
          redactions_hash TEXT,
          media_mode TEXT NOT NULL DEFAULT 'none',
          media_files INTEGER NOT NULL DEFAULT 0,
          media_bytes INTEGER NOT NULL DEFAULT 0,
          preset TEXT NOT NULL DEFAULT 'none',
          preset_rules_hash TEXT,
          schema_version INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (
            status IN ('running', 'complete', 'cancelled', 'failed', 'abandoned')
          ),
          started_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          first_message_date TEXT,
          last_message_id INTEGER,
          last_message_date TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          bytes INTEGER NOT NULL DEFAULT 0,
          tokens INTEGER NOT NULL DEFAULT 0,
          chunk_manifest_path TEXT,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS exports_lookup_idx
          ON exports(chat_id, output_path, status);
        CREATE INDEX IF NOT EXISTS exports_settings_hash_idx
          ON exports(settings_hash);
        CREATE TABLE IF NOT EXISTS messages_exported (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          exported_at TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          PRIMARY KEY (chat_id, message_id)
        );
      `);
      this.db.exec(MCP_JOBS_SCHEMA);
      this.db.pragma(`user_version = ${STATE_SCHEMA_VERSION}`);
    });
    initialize();
  }

  private verifySchema(): void {
    const rows = this.db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('exports', 'messages_exported', 'mcp_jobs')`,
      )
      .all() as Array<{ name: string }>;
    if (rows.length !== 3) {
      throw new Error(`State database schema is incomplete: ${this.path}`);
    }
  }

  /**
   * v1 -> v2 adds incremental-export bookkeeping; v2 -> v3 adds profile
   * provenance; v3 -> v4 adds redaction provenance; v4 -> v5 adds media
   * provenance; v5 -> v6 adds preset provenance; v6 -> v7 adds the mcp_jobs
   * table for persisted MCP background jobs. Older databases take all
   * steps in one transaction. Existing rows are preserved; legacy rows get
   * mode 'full', an unknown first date, no profile, redaction none, media
   * none/0 and no preset.
   */
  private migrateSchema(fromVersion: number): void {
    if (fromVersion < 1 || fromVersion >= STATE_SCHEMA_VERSION) {
      throw new Error(
        `State database schema version ${fromVersion} cannot be migrated to ` +
          `${STATE_SCHEMA_VERSION}: ${this.path}`,
      );
    }

    const migrate = this.db.transaction(() => {
      const tables = new Set(
        (
          this.db
            .prepare(
              `SELECT name FROM sqlite_master
               WHERE type = 'table' AND name IN ('exports', 'messages_exported')`,
            )
            .all() as Array<{ name: string }>
        ).map((row) => row.name),
      );
      if (!tables.has("exports") || !tables.has("messages_exported")) {
        throw new Error(`State database schema is incomplete: ${this.path}`);
      }

      const columns = new Set(
        (
          this.db.prepare("PRAGMA table_info(exports)").all() as Array<{
            name: string;
          }>
        ).map((column) => column.name),
      );
      const addColumn = (name: string, definition: string): void => {
        if (columns.has(name)) return;
        this.db.exec(`ALTER TABLE exports ADD COLUMN ${definition}`);
        columns.add(name);
      };

      addColumn("mode", "mode TEXT NOT NULL DEFAULT 'full'");
      addColumn("first_message_date", "first_message_date TEXT");
      addColumn("profile_name", "profile_name TEXT");
      addColumn("profile_hash", "profile_hash TEXT");
      addColumn("redaction", "redaction TEXT NOT NULL DEFAULT 'none'");
      addColumn("redact_ids", "redact_ids TEXT NOT NULL DEFAULT 'none'");
      addColumn("redactions_hash", "redactions_hash TEXT");
      addColumn("media_mode", "media_mode TEXT NOT NULL DEFAULT 'none'");
      addColumn("media_files", "media_files INTEGER NOT NULL DEFAULT 0");
      addColumn("media_bytes", "media_bytes INTEGER NOT NULL DEFAULT 0");
      addColumn("preset", "preset TEXT NOT NULL DEFAULT 'none'");
      addColumn("preset_rules_hash", "preset_rules_hash TEXT");

      this.db.exec(MCP_JOBS_SCHEMA);
      this.db.pragma(`user_version = ${STATE_SCHEMA_VERSION}`);
    });
    migrate();
  }

  createExport(input: CreateExportInput): ExportStateRecord {
    const exportId = input.exportId ?? randomUUID();
    const startedAt = input.startedAt ?? new Date().toISOString();
    const schemaVersion = input.schemaVersion ?? OUTPUT_SCHEMA_VERSION;
    const insert = this.db.prepare(`
      INSERT INTO exports (
        export_id, chat_id, chat_title, topic_id, output_path, format, threading,
        compression, chunking_enabled, field_set_hash, settings_hash, mode,
        profile_name, profile_hash, redaction, redact_ids, redactions_hash,
        media_mode, media_files, media_bytes, preset, preset_rules_hash,
        schema_version, status, started_at, updated_at
      ) VALUES (
        @exportId, @chatId, @chatTitle, @topicId, @outputPath, @format, @threading,
        @compression, @chunkingEnabled, @fieldSetHash, @settingsHash, @mode,
        @profileName, @profileHash, @redaction, @redactIds, @redactionsHash,
        @mediaMode, @mediaFiles, @mediaBytes, @preset, @presetRulesHash,
        @schemaVersion, 'running', @startedAt, @startedAt
      )
    `);

    insert.run({
      exportId,
      chatId: input.chatId,
      chatTitle: input.chatTitle,
      topicId: input.topicId ?? null,
      outputPath: input.outputPath,
      format: input.format,
      threading: input.threading,
      compression: input.compression,
      chunkingEnabled: input.chunkingEnabled ? 1 : 0,
      fieldSetHash: input.fieldSetHash,
      settingsHash: input.settingsHash,
      mode: input.mode ?? "full",
      profileName: input.profileName ?? null,
      profileHash: input.profileHash ?? null,
      redaction: input.redaction ?? "none",
      redactIds: input.redactIds ?? "none",
      redactionsHash: input.redactionsHash ?? null,
      mediaMode: input.mediaMode ?? "none",
      mediaFiles: input.mediaFiles ?? 0,
      mediaBytes: input.mediaBytes ?? 0,
      preset: input.preset ?? "none",
      presetRulesHash: input.presetRulesHash ?? null,
      schemaVersion,
      startedAt,
    });

    const record = this.getExport(exportId);
    if (!record) throw new Error(`Export was not created: ${exportId}`);
    return record;
  }

  getExport(exportId: string): ExportStateRecord | null {
    const row = this.db
      .prepare("SELECT * FROM exports WHERE export_id = ?")
      .get(exportId) as ExportRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  /**
   * Latest completed export for the same chat, output, settings and topic.
   * Topics compare null-safely because "entire group" is NULL in SQLite.
   */
  getLatestCompletedExport(
    query: CompletedExportQuery,
  ): ExportStateRecord | null {
    const conditions = [
      "status = 'complete'",
      "chat_id = @chatId",
      "output_path = @outputPath",
      "settings_hash = @settingsHash",
    ];
    const params: Record<string, string | number> = {
      chatId: query.chatId,
      outputPath: query.outputPath,
      settingsHash: query.settingsHash,
    };
    if (query.topicId === null) {
      conditions.push("topic_id IS NULL");
    } else {
      conditions.push("topic_id = @topicId");
      params.topicId = query.topicId;
    }

    const row = this.db
      .prepare(
        `SELECT * FROM exports
         WHERE ${conditions.join(" AND ")}
         ORDER BY finished_at DESC, id DESC
         LIMIT 1`,
      )
      .get(params) as ExportRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  getMessageHash(chatId: string, messageId: number): string | null {
    const row = this.db
      .prepare(
        `SELECT content_hash FROM messages_exported
         WHERE chat_id = ? AND message_id = ?`,
      )
      .get(chatId, messageId) as { content_hash: string } | undefined;
    return row?.content_hash ?? null;
  }

  getIncompleteExport(query: IncompleteExportQuery = {}): ExportStateRecord | null {
    const { conditions, params } = this.incompleteConditions(query);
    const row = this.db
      .prepare(
        `SELECT * FROM exports
         WHERE ${conditions.join(" AND ")}
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
      )
      .get(params) as ExportRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  listIncompleteExports(): ExportStateRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM exports
         WHERE status = 'running'
         ORDER BY updated_at DESC, id DESC`,
      )
      .all() as ExportRow[];
    return rows.map((row) => this.mapRow(row));
  }

  recordProgress(exportId: string, progress: ExportProgressUpdate): void {
    const params: Record<string, string | number | null> = {
      exportId,
      updatedAt: new Date().toISOString(),
    };
    const assignments = ["updated_at = @updatedAt"];

    if (progress.firstMessageDate !== undefined) {
      assignments.push("first_message_date = @firstMessageDate");
      params.firstMessageDate = progress.firstMessageDate;
    }
    if (progress.lastMessageId !== undefined) {
      assignments.push("last_message_id = @lastMessageId");
      params.lastMessageId = progress.lastMessageId;
    }
    if (progress.lastMessageDate !== undefined) {
      assignments.push("last_message_date = @lastMessageDate");
      params.lastMessageDate = progress.lastMessageDate;
    }
    if (progress.messageCount !== undefined) {
      assignments.push("message_count = @messageCount");
      params.messageCount = progress.messageCount;
    }
    if (progress.bytes !== undefined) {
      assignments.push("bytes = @bytes");
      params.bytes = progress.bytes;
    }
    if (progress.tokens !== undefined) {
      assignments.push("tokens = @tokens");
      params.tokens = progress.tokens;
    }
    if (progress.mediaFiles !== undefined) {
      assignments.push("media_files = @mediaFiles");
      params.mediaFiles = progress.mediaFiles;
    }
    if (progress.mediaBytes !== undefined) {
      assignments.push("media_bytes = @mediaBytes");
      params.mediaBytes = progress.mediaBytes;
    }

    const result = this.db
      .prepare(`UPDATE exports SET ${assignments.join(", ")} WHERE export_id = @exportId`)
      .run(params);
    this.requireExport(result.changes, exportId);
  }

  recordMessages(
    chatId: string,
    messages: readonly ExportedMessage[],
    exportedAt: string = new Date().toISOString(),
  ): void {
    if (messages.length === 0) return;

    const insert = this.db.prepare(`
      INSERT INTO messages_exported (chat_id, message_id, exported_at, content_hash)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id, message_id) DO UPDATE SET
        exported_at = excluded.exported_at,
        content_hash = excluded.content_hash
    `);
    const write = this.db.transaction((items: readonly ExportedMessage[]) => {
      for (const message of items) {
        if (!Number.isSafeInteger(message.id)) {
          throw new Error(`Invalid message id: ${String(message.id)}`);
        }
        if (!message.contentHash) {
          throw new Error(`Missing content hash for message ${message.id}`);
        }
        insert.run(chatId, message.id, exportedAt, message.contentHash);
      }
    });
    write(messages);
  }

  completeExport(exportId: string, input: CompleteExportInput): void {
    const params: Record<string, string | number | null> = {
      exportId,
      updatedAt: new Date().toISOString(),
      messageCount: input.messageCount,
      bytes: input.bytes,
      tokens: input.tokens,
      chunkManifestPath: input.chunkManifestPath ?? null,
    };
    const assignments = [
      "status = 'complete'",
      "updated_at = @updatedAt",
      "finished_at = @updatedAt",
      "message_count = @messageCount",
      "bytes = @bytes",
      "tokens = @tokens",
      "chunk_manifest_path = @chunkManifestPath",
      "error = NULL",
    ];

    if (input.firstMessageDate !== undefined) {
      assignments.push("first_message_date = @firstMessageDate");
      params.firstMessageDate = input.firstMessageDate;
    }
    if (input.lastMessageId !== undefined) {
      assignments.push("last_message_id = @lastMessageId");
      params.lastMessageId = input.lastMessageId;
    }
    if (input.lastMessageDate !== undefined) {
      assignments.push("last_message_date = @lastMessageDate");
      params.lastMessageDate = input.lastMessageDate;
    }
    if (input.mediaFiles !== undefined) {
      assignments.push("media_files = @mediaFiles");
      params.mediaFiles = input.mediaFiles;
    }
    if (input.mediaBytes !== undefined) {
      assignments.push("media_bytes = @mediaBytes");
      params.mediaBytes = input.mediaBytes;
    }

    const result = this.db
      .prepare(`UPDATE exports SET ${assignments.join(", ")} WHERE export_id = @exportId`)
      .run(params);
    this.requireExport(result.changes, exportId);
  }

  cancelExport(exportId: string, progress: ExportProgressUpdate = {}): void {
    this.finishWithProgress(exportId, "cancelled", progress, null);
  }

  failExport(
    exportId: string,
    error: string,
    progress: ExportProgressUpdate = {},
  ): void {
    this.finishWithProgress(exportId, "failed", progress, error);
  }

  abandonExport(exportId: string): void {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE exports
         SET status = 'abandoned', updated_at = @now, finished_at = @now
         WHERE export_id = @exportId`,
      )
      .run({ exportId, now });
    this.requireExport(result.changes, exportId);
  }

  listMcpJobs(): McpJobRow[] {
    return this.db
      .prepare(
        `SELECT job_id, kind, status, args_hash, created_at, started_at,
                finished_at, progress_json, warnings_json, error, hint,
                exit_code, result_json, active_export_updated,
                active_export_error, cli_pid, updated_at
         FROM mcp_jobs
         ORDER BY created_at ASC, job_id ASC`,
      )
      .all() as McpJobRow[];
  }

  saveMcpJob(row: McpJobRow): void {
    this.db
      .prepare(
        `INSERT INTO mcp_jobs (
           job_id, kind, status, args_hash, created_at, started_at,
           finished_at, progress_json, warnings_json, error, hint,
           exit_code, result_json, active_export_updated,
           active_export_error, cli_pid, updated_at
         ) VALUES (
           @job_id, @kind, @status, @args_hash, @created_at, @started_at,
           @finished_at, @progress_json, @warnings_json, @error, @hint,
           @exit_code, @result_json, @active_export_updated,
           @active_export_error, @cli_pid, @updated_at
         )
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           progress_json = excluded.progress_json,
           warnings_json = excluded.warnings_json,
           error = excluded.error,
           hint = excluded.hint,
           exit_code = excluded.exit_code,
           result_json = excluded.result_json,
           active_export_updated = excluded.active_export_updated,
           active_export_error = excluded.active_export_error,
           cli_pid = excluded.cli_pid,
           updated_at = excluded.updated_at`,
      )
      .run(row);
  }

  pruneMcpJobs(keep: number): void {
    const limit = Math.max(1, Math.floor(keep));
    this.db
      .prepare(
        `DELETE FROM mcp_jobs
         WHERE job_id NOT IN (
           SELECT job_id FROM mcp_jobs
           ORDER BY updated_at DESC, job_id DESC
           LIMIT ${limit}
         )`,
      )
      .run();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private finishWithProgress(
    exportId: string,
    status: "cancelled" | "failed",
    progress: ExportProgressUpdate,
    error: string | null,
  ): void {
    const params: Record<string, string | number | null> = {
      exportId,
      updatedAt: new Date().toISOString(),
      status,
      error,
    };
    const assignments = [
      "status = @status",
      "updated_at = @updatedAt",
      "finished_at = @updatedAt",
    ];

    if (status === "failed") assignments.push("error = @error");

    if (progress.firstMessageDate !== undefined) {
      assignments.push("first_message_date = @firstMessageDate");
      params.firstMessageDate = progress.firstMessageDate;
    }
    if (progress.lastMessageId !== undefined) {
      assignments.push("last_message_id = @lastMessageId");
      params.lastMessageId = progress.lastMessageId;
    }
    if (progress.lastMessageDate !== undefined) {
      assignments.push("last_message_date = @lastMessageDate");
      params.lastMessageDate = progress.lastMessageDate;
    }
    if (progress.messageCount !== undefined) {
      assignments.push("message_count = @messageCount");
      params.messageCount = progress.messageCount;
    }
    if (progress.bytes !== undefined) {
      assignments.push("bytes = @bytes");
      params.bytes = progress.bytes;
    }
    if (progress.tokens !== undefined) {
      assignments.push("tokens = @tokens");
      params.tokens = progress.tokens;
    }
    if (progress.mediaFiles !== undefined) {
      assignments.push("media_files = @mediaFiles");
      params.mediaFiles = progress.mediaFiles;
    }
    if (progress.mediaBytes !== undefined) {
      assignments.push("media_bytes = @mediaBytes");
      params.mediaBytes = progress.mediaBytes;
    }

    const result = this.db
      .prepare(`UPDATE exports SET ${assignments.join(", ")} WHERE export_id = @exportId`)
      .run(params);
    this.requireExport(result.changes, exportId);
  }

  private incompleteConditions(query: IncompleteExportQuery): {
    conditions: string[];
    params: Record<string, string>;
  } {
    const conditions = ["status = 'running'"];
    const params: Record<string, string> = {};
    if (query.exportId !== undefined) {
      conditions.push("export_id = @exportId");
      params.exportId = query.exportId;
    }
    if (query.chatId !== undefined) {
      conditions.push("chat_id = @chatId");
      params.chatId = query.chatId;
    }
    if (query.outputPath !== undefined) {
      conditions.push("output_path = @outputPath");
      params.outputPath = query.outputPath;
    }
    if (query.settingsHash !== undefined) {
      conditions.push("settings_hash = @settingsHash");
      params.settingsHash = query.settingsHash;
    }
    return { conditions, params };
  }

  private requireExport(changes: number, exportId: string): void {
    if (changes === 0) throw new Error(`Unknown export: ${exportId}`);
  }

  private mapRow(row: ExportRow): ExportStateRecord {
    return {
      id: row.id,
      exportId: row.export_id,
      chatId: row.chat_id,
      chatTitle: row.chat_title,
      topicId: row.topic_id,
      outputPath: row.output_path,
      format: row.format as ExportFormat,
      threading: row.threading as ThreadingMode,
      compression: row.compression as Compression,
      chunkingEnabled: row.chunking_enabled === 1,
      fieldSetHash: row.field_set_hash,
      settingsHash: row.settings_hash,
      mode: (row.mode as ExportMode | undefined) ?? "full",
      profileName: row.profile_name ?? null,
      profileHash: row.profile_hash ?? null,
      redaction: (row.redaction as RedactionMode | undefined) ?? "none",
      redactIds: (row.redact_ids as RedactionIdMode | undefined) ?? "none",
      redactionsHash: row.redactions_hash ?? null,
      mediaMode: (row.media_mode as "none" | "photos" | "all" | undefined) ?? "none",
      mediaFiles: row.media_files ?? 0,
      mediaBytes: row.media_bytes ?? 0,
      preset: (row.preset as PresetName | "none" | undefined) ?? "none",
      presetRulesHash: row.preset_rules_hash ?? null,
      schemaVersion: row.schema_version,
      status: row.status as StateExportStatus,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
      firstMessageDate: row.first_message_date ?? null,
      lastMessageId: row.last_message_id,
      lastMessageDate: row.last_message_date,
      messageCount: row.message_count,
      bytes: row.bytes,
      tokens: row.tokens,
      chunkManifestPath: row.chunk_manifest_path,
      error: row.error,
    };
  }
}
