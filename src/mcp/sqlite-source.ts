import Database from "better-sqlite3";
import {
  dateOnlySince,
  dateOnlyUntil,
  MAX_CONTEXT_MESSAGES,
  MAX_SEARCH_RESULTS,
  MAX_THREAD_MESSAGES,
  McpSourceError,
  textLengthWarning,
  type ChatSummary,
  type ExportSource,
  type McpMedia,
  type McpMessage,
  type SearchOptions,
  type SearchResult,
  type SourceCapabilities,
  type SourceMetadata,
  type TopicSummary,
} from "./types.js";

interface SqliteRow {
  _rowid: number;
  id: number | null;
  date: string | null;
  sender_id: string | null;
  sender_name: string | null;
  reply_to_id: number | null;
  reply_to_exported: number | null;
  thread_root_id: number | null;
  edited_at: string | null;
  text: string;
  media_type: string | null;
  media_path: string | null;
  media_size: number | null;
  media_mime: string | null;
  media_sha256: string | null;
}

interface MetaRecord {
  [key: string]: string;
}

const FIELD_COLUMNS = [
  "id",
  "date",
  "sender_id",
  "sender_name",
  "reply_to_id",
  "edited_at",
] as const;

function rowIdFromSynthetic(id: string): number | null {
  const match = /^sqlite-(\d+)$/.exec(id.trim());
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function syntheticRowId(rowId: number): string {
  return `sqlite-${String(rowId).padStart(6, "0")}`;
}

function parseInteger(value: string | undefined): number | null {
  if (value === undefined || !/^-?\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function ftsQuery(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"`)
    .join(" AND ");
}

export class SqliteSource implements ExportSource {
  private readonly db: Database.Database;
  private readonly path: string;
  private readonly columns: Set<string>;
  private readonly hasFts: boolean;
  private readonly hasMedia: boolean;
  private readonly meta: SourceMetadata;
  private readonly selectColumnsSql: string;
  private readonly mediaJoinSql: string;
  private closed = false;

  private constructor(
    db: Database.Database,
    path: string,
    columns: Set<string>,
    hasFts: boolean,
    hasMedia: boolean,
    meta: SourceMetadata,
  ) {
    this.db = db;
    this.path = path;
    this.columns = columns;
    this.hasFts = hasFts;
    this.hasMedia = hasMedia;
    this.meta = meta;
    this.mediaJoinSql = hasMedia
      ? "LEFT JOIN media md ON md.message_id = m.id"
      : "";
    this.selectColumnsSql = [
      "m.rowid AS _rowid",
      this.columnOrNull("id"),
      this.columnOrNull("date"),
      this.columnOrNull("sender_id"),
      this.columnOrNull("sender_name"),
      this.columnOrNull("reply_to_id"),
      this.columnOrNull("reply_to_exported"),
      this.columnOrNull("thread_root_id"),
      this.columnOrNull("edited_at"),
      "m.text AS text",
      hasMedia ? "md.type AS media_type" : "NULL AS media_type",
      hasMedia ? "md.path AS media_path" : "NULL AS media_path",
      hasMedia ? "md.size AS media_size" : "NULL AS media_size",
      hasMedia ? "md.mime AS media_mime" : "NULL AS media_mime",
      hasMedia ? "md.sha256 AS media_sha256" : "NULL AS media_sha256",
    ].join(", ");
  }

  private columnOrNull(name: string): string {
    return this.columns.has(name) ? `m.${name} AS ${name}` : `NULL AS ${name}`;
  }

  static open(path: string): SqliteSource {
    let db: Database.Database;
    try {
      db = new Database(path, { readonly: true, fileMustExist: true });
      db.pragma("busy_timeout = 5000");
      db.pragma("query_only = ON");
    } catch {
      throw new McpSourceError(
        `The SQLite export is not a readable SQLite database: ${path}`,
      );
    }

    try {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tables = new Set(tableRows.map((row) => row.name));
      if (!tables.has("messages")) {
        throw new McpSourceError(
          `The SQLite export has no messages table: ${path}`,
        );
      }
      const columns = new Set(
        (
          db.prepare("PRAGMA table_info(messages)").all() as Array<{
            name: string;
          }>
        ).map((column) => column.name),
      );
      if (!columns.has("text")) {
        throw new McpSourceError(
          `The SQLite export messages table has no text column: ${path}`,
        );
      }
      const hasFts = tables.has("messages_fts");
      const hasMedia = tables.has("media");
      const metaRecord = readMeta(db, tables);
      const metadata = buildMetadata(
        db,
        path,
        columns,
        hasFts,
        hasMedia,
        metaRecord,
      );
      return new SqliteSource(db, path, columns, hasFts, hasMedia, metadata);
    } catch (error) {
      db.close();
      if (error instanceof McpSourceError) throw error;
      throw new McpSourceError(
        `The SQLite export could not be read: ${path}`,
      );
    }
  }

  metadata(): SourceMetadata {
    return this.meta;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async search(query: string, options: SearchOptions): Promise<SearchResult> {
    const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(options.limit)));
    const offset = Math.max(0, Math.trunc(options.offset));
    const { clauses, params } = this.filters(options);
    const trimmed = query.trim();

    if (this.hasFts && trimmed) {
      try {
        return this.searchFts(trimmed, clauses, params, limit, offset);
      } catch {
        // FTS is an optimization. A corrupt or incompatible virtual table
        // must not make the export unreadable.
      }
    }
    return this.searchLike(trimmed, clauses, params, limit, offset);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getMessage(id: string): Promise<McpMessage | null> {
    const rowId = this.resolveRowId(id);
    if (rowId === null) return null;
    const row = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         WHERE m.rowid = ?`,
      )
      .get(rowId) as SqliteRow | undefined;
    return row ? this.rowToMessage(row) : null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getContext(
    id: string,
    before: number,
    after: number,
  ): Promise<McpMessage[]> {
    const rowId = this.resolveRowId(id);
    if (rowId === null) return [];
    const safeBefore = Math.min(10, Math.max(0, Math.trunc(before)));
    const safeAfter = Math.min(10, Math.max(0, Math.trunc(after)));

    const target = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         WHERE m.rowid = ?`,
      )
      .get(rowId) as SqliteRow | undefined;
    if (!target) return [];

    const earlier = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         WHERE m.rowid < ?
         ORDER BY m.rowid DESC
         LIMIT ?`,
      )
      .all(rowId, safeBefore) as SqliteRow[];
    const later = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         WHERE m.rowid > ?
         ORDER BY m.rowid ASC
         LIMIT ?`,
      )
      .all(rowId, safeAfter) as SqliteRow[];

    return [
      ...earlier.reverse().map((row) => this.rowToMessage(row)),
      this.rowToMessage(target),
      ...later.map((row) => this.rowToMessage(row)),
    ].slice(0, MAX_CONTEXT_MESSAGES);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getThread(id: string, limit: number): Promise<McpMessage[]> {
    const safeLimit = Math.min(
      MAX_THREAD_MESSAGES,
      Math.max(1, Math.trunc(limit)),
    );
    const rowId = this.resolveRowId(id);
    if (rowId === null) return [];
    const target = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         WHERE m.rowid = ?`,
      )
      .get(rowId) as SqliteRow | undefined;
    if (!target) return [];

    if (this.meta.capabilities.threads === "none") {
      return [this.rowToMessage(target)];
    }

    if (this.meta.capabilities.threads === "native") {
      const root =
        target.thread_root_id !== null ? target.thread_root_id : target.id;
      if (root !== null) {
        const rows = this.db
          .prepare(
            `SELECT ${this.selectColumnsSql}
             FROM messages m ${this.mediaJoinSql}
             WHERE m.thread_root_id = @root OR m.id = @root
             ORDER BY m.rowid ASC
             LIMIT @limit`,
          )
          .all({ root, limit: safeLimit }) as SqliteRow[];
        return rows.map((row) => this.rowToMessage(row));
      }
      return [this.rowToMessage(target)];
    }

    if (target.id === null) return [this.rowToMessage(target)];

    try {
      const rootRow = this.db
        .prepare(
          `WITH RECURSIVE ancestors(id, reply_to_id, depth) AS (
             SELECT id, reply_to_id, 0 FROM messages WHERE id = @id
             UNION ALL
             SELECT m.id, m.reply_to_id, a.depth + 1
             FROM messages m JOIN ancestors a ON m.id = a.reply_to_id
             WHERE a.depth < 1000
           )
           SELECT id FROM ancestors ORDER BY depth DESC LIMIT 1`,
        )
        .get({ id: target.id }) as { id: number } | undefined;
      const root = rootRow?.id ?? target.id;
      const rows = this.db
        .prepare(
          `WITH RECURSIVE thread(id) AS (
             SELECT @root
             UNION
             SELECT id FROM messages WHERE reply_to_id = @root
             UNION
             SELECT m.id FROM messages m JOIN thread t ON m.reply_to_id = t.id
           )
           SELECT ${this.selectColumnsSql}
           FROM messages m ${this.mediaJoinSql}
           WHERE m.id IN (SELECT id FROM thread)
           ORDER BY m.rowid ASC
           LIMIT @limit`,
        )
        .all({ root, limit: safeLimit }) as SqliteRow[];
      if (rows.length > 0) return rows.map((row) => this.rowToMessage(row));
    } catch {
      // A malformed reply graph must not hide the target message.
    }
    return [this.rowToMessage(target)];
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async listChats(): Promise<ChatSummary[]> {
    return [
      {
        chatId: this.meta.chatId,
        title: this.meta.chatTitle,
        messageCount: this.meta.messageCount,
        outputPath: this.meta.outputPath,
        format: this.meta.capabilities.format,
      },
    ];
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async listTopics(): Promise<TopicSummary[]> {
    return [
      {
        topicId: this.meta.topicId,
        label:
          this.meta.topicLabel ??
          (this.meta.topicId === null
            ? "Entire group"
            : `Topic #${this.meta.topicId}`),
        messageCount: this.meta.messageCount,
        isCurrent: true,
      },
    ];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private resolveRowId(id: string): number | null {
    const synthetic = rowIdFromSynthetic(id);
    if (synthetic !== null) return synthetic;
    if (!this.columns.has("id")) return null;
    const parsed = /^\d+$/.test(id.trim()) ? Number(id.trim()) : Number.NaN;
    if (!Number.isSafeInteger(parsed)) return null;
    const row = this.db
      .prepare("SELECT rowid AS row_id FROM messages WHERE id = ?")
      .get(parsed) as { row_id: number } | undefined;
    return row?.row_id ?? null;
  }

  private filters(options: SearchOptions): {
    clauses: string[];
    params: Record<string, string | number>;
  } {
    const clauses: string[] = [];
    const params: Record<string, string | number> = {};
    if (options.since) {
      clauses.push("m.date >= @since");
      params.since = dateOnlySince(options.since);
    }
    if (options.until) {
      clauses.push("m.date <= @until");
      params.until = dateOnlyUntil(options.until);
    }
    if (options.sender?.trim()) {
      clauses.push(
        "(LOWER(COALESCE(m.sender_name, '')) = LOWER(@sender) OR m.sender_id = @sender)",
      );
      params.sender = options.sender.trim();
    }
    if (options.threadRootId) {
      const rootValue = /^\d+$/.test(options.threadRootId.trim())
        ? Number(options.threadRootId.trim())
        : options.threadRootId;
      if (this.meta.capabilities.threads === "native") {
        clauses.push("(m.thread_root_id = @threadRoot OR m.id = @threadRoot)");
        params.threadRoot = rootValue;
      } else if (this.meta.capabilities.threads === "approximate") {
        clauses.push(
          `m.id IN (
             WITH RECURSIVE thread(id) AS (
               SELECT id FROM messages WHERE id = @threadRoot
               UNION
               SELECT id FROM messages WHERE reply_to_id = @threadRoot
               UNION
               SELECT child.id FROM messages child
               JOIN thread parent ON child.reply_to_id = parent.id
             )
             SELECT id FROM thread WHERE id IS NOT NULL
           )`,
        );
        params.threadRoot = rootValue;
      } else {
        clauses.push("1 = 0");
      }
    }
    return { clauses, params };
  }

  private searchFts(
    query: string,
    clauses: string[],
    params: Record<string, string | number>,
    limit: number,
    offset: number,
  ): SearchResult {
    const match = ftsQuery(query);
    if (!match) return { messages: [], total: 0, hasMore: false };
    const where = ["f MATCH @fts", ...clauses];
    const allParams = { ...params, fts: match };
    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS total
         FROM messages m JOIN messages_fts f ON f.rowid = m.rowid
         WHERE ${where.join(" AND ")}`,
      )
      .get(allParams) as { total: number };
    const rows = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m
         JOIN messages_fts f ON f.rowid = m.rowid
         ${this.mediaJoinSql}
         WHERE ${where.join(" AND ")}
         ORDER BY m.rowid ASC
         LIMIT @limit OFFSET @offset`,
      )
      .all({ ...allParams, limit, offset }) as SqliteRow[];
    return {
      messages: rows.map((row) => this.rowToMessage(row)),
      total: totalRow.total,
      hasMore: offset + rows.length < totalRow.total,
    };
  }

  private searchLike(
    query: string,
    clauses: string[],
    params: Record<string, string | number>,
    limit: number,
    offset: number,
  ): SearchResult {
    const allParams: Record<string, string | number> = { ...params };
    const where = [...clauses];
    if (query) {
      const tokens = query.split(/\s+/).filter(Boolean);
      tokens.forEach((token, index) => {
        const key = `like${index}`;
        where.push(
          `(m.text LIKE @${key} ESCAPE '\\' OR COALESCE(m.sender_name, '') LIKE @${key} ESCAPE '\\')`,
        );
        allParams[key] = `%${escapeLike(token)}%`;
      });
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM messages m ${whereSql}`)
      .get(allParams) as { total: number };
    const rows = this.db
      .prepare(
        `SELECT ${this.selectColumnsSql}
         FROM messages m ${this.mediaJoinSql}
         ${whereSql}
         ORDER BY m.rowid ASC
         LIMIT @limit OFFSET @offset`,
      )
      .all({ ...allParams, limit, offset }) as SqliteRow[];
    return {
      messages: rows.map((row) => this.rowToMessage(row)),
      total: totalRow.total,
      hasMore: offset + rows.length < totalRow.total,
    };
  }

  private rowToMessage(row: SqliteRow): McpMessage {
    const native =
      typeof row.id === "number" && Number.isSafeInteger(row.id)
        ? row.id
        : null;
    const id = native === null ? syntheticRowId(row._rowid) : String(native);
    const media =
      row.media_type && row.media_path
        ? ({
            type: row.media_type,
            path: row.media_path,
            size: row.media_size ?? 0,
            mime: row.media_mime ?? "",
            sha256: row.media_sha256 ?? "",
          } satisfies McpMedia)
        : undefined;
    return {
      id,
      ...(native !== null ? { numericId: native } : {}),
      ...(row.date ? { date: row.date } : {}),
      ...(row.sender_id ? { senderId: row.sender_id } : {}),
      ...(row.sender_name ? { senderName: row.sender_name } : {}),
      text: row.text,
      ...(row.reply_to_id !== null
        ? { replyToId: String(row.reply_to_id) }
        : {}),
      ...(this.columns.has("reply_to_exported")
        ? {
            replyToExported:
              row.reply_to_exported === null
                ? null
                : row.reply_to_exported !== 0,
          }
        : {}),
      ...(row.thread_root_id !== null
        ? { threadRootId: String(row.thread_root_id) }
        : {}),
      ...(row.edited_at ? { editedAt: row.edited_at } : {}),
      ...(media ? { media } : {}),
    };
  }
}

function readMeta(
  db: Database.Database,
  tables: Set<string>,
): MetaRecord {
  if (!tables.has("export_meta")) return {};
  try {
    const rows = db
      .prepare("SELECT key, value FROM export_meta")
      .all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  } catch {
    return {};
  }
}

function buildMetadata(
  db: Database.Database,
  path: string,
  columns: Set<string>,
  hasFts: boolean,
  hasMedia: boolean,
  metaRecord: MetaRecord,
): SourceMetadata {
  const counts = db
    .prepare(
      `SELECT COUNT(*) AS total,
              ${columns.has("id") ? "COUNT(id)" : "0"} AS with_id,
              ${columns.has("thread_root_id") ? "COUNT(thread_root_id)" : "0"} AS with_root
       FROM messages`,
    )
    .get() as { total: number; with_id: number; with_root: number };
  const range = db
    .prepare(
      `SELECT MIN(${columns.has("date") ? "date" : "NULL"}) AS first_date,
              MAX(${columns.has("date") ? "date" : "NULL"}) AS last_date
       FROM messages`,
    )
    .get() as { first_date: string | null; last_date: string | null };

  const warnings: string[] = [];
  let ids: SourceCapabilities["ids"];
  if (!columns.has("id") || counts.with_id < counts.total) {
    ids = "synthetic";
    warnings.push(
      "Some or all messages have no Message ID; synthetic IDs are based on row order and are stable only for this file.",
    );
  } else {
    ids = "native";
  }

  let threads: SourceCapabilities["threads"];
  if (!columns.has("id")) {
    threads = "none";
  } else if (counts.with_root > 0) {
    threads = "native";
  } else if (columns.has("reply_to_id")) {
    threads = "approximate";
    warnings.push(
      "Threads are reconstructed from reply_to_id and are approximate.",
    );
  } else {
    threads = "none";
  }

  if (!hasFts) {
    warnings.push("The SQLite full-text table is missing; search uses a scan.");
  }
  if (!metaRecord.group_id && !metaRecord.group) {
    warnings.push("The SQLite export has no readable export_meta metadata.");
  }
  warnings.push(textLengthWarning());

  const topicId = parseInteger(metaRecord.topic_id);
  const fields = parseFields(metaRecord.fields, columns);
  const redaction =
    metaRecord.redaction_mode !== undefined || metaRecord.redact_ids !== undefined
      ? {
          mode: metaRecord.redaction_mode ?? "none",
          ids: metaRecord.redact_ids ?? "none",
          map_hash: metaRecord.redactions_hash ?? null,
        }
      : null;
  const media =
    metaRecord.media_mode !== undefined
      ? {
          mode: metaRecord.media_mode,
          dir: metaRecord.media_dir ?? null,
          types: (metaRecord.media_types ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean),
          max_bytes: parseInteger(metaRecord.media_max_bytes),
          files: parseInteger(metaRecord.media_files),
          bytes: parseInteger(metaRecord.media_bytes),
        }
      : null;

  return {
    chatId: metaRecord.group_id ?? null,
    chatTitle: metaRecord.group ?? null,
    topicId,
    topicLabel: metaRecord.scope ?? null,
    format: "sqlite",
    threading: metaRecord.threading ?? null,
    compression: null,
    fields,
    messageCount: counts.total,
    firstDate: range.first_date,
    lastDate: range.last_date,
    schemaVersion: parseInteger(metaRecord.schema_version),
    redaction,
    media,
    outputPath: path,
    capabilities: {
      format: "sqlite",
      ids,
      threads,
      search: hasFts ? "fts" : "scan",
      media: hasMedia,
      chunked: false,
      warnings,
    },
  };
}

function parseFields(
  value: string | undefined,
  columns: Set<string>,
): string[] {
  if (value) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (Array.isArray(parsed)) {
        const fields = parsed.filter(
          (field): field is string => typeof field === "string",
        );
        if (fields.length > 0) return fields;
      }
    } catch {
      // Fall back to the physical columns.
    }
  }
  return FIELD_COLUMNS.filter((field) => columns.has(field));
}
