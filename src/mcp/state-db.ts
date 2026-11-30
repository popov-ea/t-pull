import { resolve } from "node:path";
import Database from "better-sqlite3";

export interface StateExportRow {
  exportId: string;
  chatId: string;
  chatTitle: string;
  topicId: number | null;
  outputPath: string;
  format: string;
  status: string;
  messageCount: number;
  lastMessageId: number | null;
  updatedAt: string;
}

export interface StateExportList {
  rows: StateExportRow[];
  warning?: string;
}

interface StateRow {
  export_id: string;
  chat_id: string;
  chat_title: string;
  topic_id: number | null;
  output_path: string;
  format: string;
  status: string;
  message_count: number;
  last_message_id: number | null;
  updated_at: string;
}

/**
 * Reads completed and running exports without creating, migrating or writing
 * the state database. Missing or unreadable databases are reported as an
 * unavailable source instead of failing the MCP server.
 */
export function readStateExports(path: string): StateExportList {
  let db: Database.Database;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    db.pragma("busy_timeout = 5000");
    db.pragma("query_only = ON");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { rows: [] };
    }
    return {
      rows: [],
      warning:
        "The state database is unavailable; showing the current export only.",
    };
  }

  try {
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'exports'",
      )
      .get() as { name: string } | undefined;
    if (!table) {
      return {
        rows: [],
        warning:
          "The state database has no exports table; showing the current export only.",
      };
    }
    const rows = db
      .prepare(
        `SELECT export_id, chat_id, chat_title, topic_id, output_path, format,
                status, message_count, last_message_id, updated_at
         FROM exports
         WHERE status IN ('complete', 'running')
         ORDER BY updated_at DESC, id DESC`,
      )
      .all() as StateRow[];
    return { rows: rows.map(mapRow) };
  } catch {
    return {
      rows: [],
      warning:
        "The state database could not be read; showing the current export only.",
    };
  } finally {
    db.close();
  }
}

export function isCurrentPath(rowPath: string, exportPath: string): boolean {
  return resolve(rowPath) === resolve(exportPath);
}

function mapRow(row: StateRow): StateExportRow {
  return {
    exportId: row.export_id,
    chatId: row.chat_id,
    chatTitle: row.chat_title,
    topicId: row.topic_id,
    outputPath: row.output_path,
    format: row.format,
    status: row.status,
    messageCount: row.message_count,
    lastMessageId: row.last_message_id,
    updatedAt: row.updated_at,
  };
}
