import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type GetPromptResult,
  type ReadResourceResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  CliToolError,
  buildExportArgs,
  buildPushArgs,
  defaultCliPath,
  runCliJson,
  type ExportToolInput,
  type PushToolInput,
} from "./cli.js";
import { JobManager, type JobSnapshot } from "./jobs.js";
import { SqliteJobStore } from "./job-store.js";
import {
  resolveConfigScopedPath,
  resolveToolPath,
} from "./security.js";
import { SourceManager } from "./source-manager.js";
import {
  isCurrentPath,
  readStateExports,
  type StateExportList,
  type StateExportRow,
} from "./state-db.js";
import {
  MAX_SEARCH_RESULTS,
  McpSourceError,
  clampInt,
  sourceDocuments,
  truncateMessage,
  truncateMessages,
  type ExportSource,
  type McpMessage,
  type SourceMetadata,
} from "./types.js";

export interface CreateMcpServerOptions {
  /** Existing export to open at startup. Optional when export jobs are enabled. */
  exportPath?: string;
  stateDbPath?: string;
  version?: string;
  /** Built headless CLI used for background export and push jobs. */
  cliPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Disable Telegram jobs and keep the server read-only. */
  readOnly?: boolean;
  /**
   * Allow start_export to load formatter plugins. Off by default: plugins
   * execute with full trust inside the exporter process.
   */
  allowPlugins?: boolean;
  /**
   * Allow profiles, preset rules, redaction maps, media and job input paths
   * outside the t-pull config directory. Off by default: config-scoped paths
   * are confined to the config directory and every other path input is
   * rejected when it points into a protected system location.
   */
  allowArbitraryPaths?: boolean;
}

export interface McpServerHandle {
  server: McpServer;
  /** The export that read tools currently use, if any. */
  readonly source: ExportSource | null;
  readonly sources: SourceManager;
  /** Null in read-only mode. */
  readonly jobs: JobManager | null;
  close(): Promise<void>;
}

export const SERVER_NAME = "t-pull";

export const SERVER_INSTRUCTIONS =
  "This server can read one active t-pull export and, unless started with " +
  "--read-only, start background Telegram export and Qdrant push jobs. Start " +
  "with describe_export and respect its capabilities and warnings. Prefer " +
  "search_messages and then get_context or get_thread for a specific result. " +
  "Use list_telegram_chats and list_telegram_topics before start_export. Poll " +
  "get_job_status after starting a job; a successful export becomes the " +
  "active export automatically. Markdown exports have synthetic IDs and " +
  "approximate threads; never assume they have stable Telegram message IDs. " +
  "Media metadata may be listed, but media file contents are never available. " +
  "Jobs run with the saved Telegram session and write to disk; pass dry_run: " +
  "true to start_export or start_push to preview the exact CLI argv without " +
  "starting. Unless the server was started with --allow-plugins, formatter " +
  "plugins are rejected. Unless it was started with --allow-arbitrary-paths, " +
  "profiles, preset rules and redaction maps must live inside the t-pull " +
  "config directory, and output, media and job input paths must not point " +
  "into protected system locations.";

interface ExportListEntry {
  export_id: string | null;
  chat_id: string | null;
  chat_title: string | null;
  output_path: string;
  format: string;
  status: string;
  message_count: number;
  last_message_id: number | null;
  updated_at: string | null;
  is_current: boolean;
}

interface ChatListEntry {
  chat_id: string | null;
  title: string | null;
  message_count: number;
  output_path: string;
  format: string;
  is_current: boolean;
}

interface TopicListEntry {
  topic_id: number | null;
  label: string;
  message_count: number;
  is_current: boolean;
}

const TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const READ_ONLY_NETWORK_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

const LOCAL_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const EMPTY_INPUT = {};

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

function textResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function safeToolError(error: unknown): string {
  if (
    error instanceof McpSourceError ||
    error instanceof McpError ||
    error instanceof CliToolError
  ) {
    return error.message;
  }
  // Never surface message text, SQL or stack traces from unexpected failures.
  return "The request could not be completed.";
}

function messageText(message: McpMessage): string {
  return truncateMessage(message).text;
}

function promptMessageLines(messages: readonly McpMessage[]): string {
  return messages
    .map((message) => {
      const details = [
        `[${message.id}]`,
        message.date ?? "unknown date",
        message.senderName ?? "unknown sender",
      ];
      return `${details.join(" · ")}\n${messageText(message)}`;
    })
    .join("\n\n");
}

function currentMetadata(source: ExportSource): SourceMetadata {
  return source.metadata();
}

function listExports(
  source: ExportSource | null,
  stateDbPath: string | undefined,
): ExportListEntry[] {
  const metadata = source?.metadata();
  const state: StateExportList = stateDbPath
    ? readStateExports(stateDbPath)
    : { rows: [] };
  const entries: ExportListEntry[] = [];
  let currentMatched = false;

  for (const row of state.rows) {
    const isCurrent =
      metadata !== undefined &&
      !currentMatched &&
      isCurrentPath(row.outputPath, metadata.outputPath);
    if (isCurrent) currentMatched = true;
    entries.push(stateEntry(row, isCurrent));
  }

  if (metadata !== undefined && !currentMatched) {
    entries.unshift({
      export_id: null,
      chat_id: metadata.chatId,
      chat_title: metadata.chatTitle,
      output_path: metadata.outputPath,
      format: metadata.format,
      status: "current",
      message_count: metadata.messageCount,
      last_message_id: null,
      updated_at: null,
      is_current: true,
    });
  }

  entries.sort((left, right) => {
    if (left.is_current !== right.is_current) return left.is_current ? -1 : 1;
    return (right.updated_at ?? "").localeCompare(left.updated_at ?? "");
  });

  return entries;
}

function stateEntry(row: StateExportRow, isCurrent: boolean): ExportListEntry {
  return {
    export_id: row.exportId,
    chat_id: row.chatId,
    chat_title: row.chatTitle,
    output_path: row.outputPath,
    format: row.format,
    status: row.status,
    message_count: row.messageCount,
    last_message_id: row.lastMessageId,
    updated_at: row.updatedAt,
    is_current: isCurrent,
  };
}

async function listChats(
  source: ExportSource | null,
  stateDbPath: string | undefined,
): Promise<ChatListEntry[]> {
  const current = source ? (await source.listChats())[0] : undefined;
  const state: StateExportList = stateDbPath
    ? readStateExports(stateDbPath)
    : { rows: [] };
  const chats: ChatListEntry[] = current
    ? [
        {
          chat_id: current.chatId,
          title: current.title,
          message_count: current.messageCount,
          output_path: current.outputPath,
          format: current.format,
          is_current: true,
        },
      ]
    : [];
  const seen = new Set<string>();
  if (current?.chatId) seen.add(current.chatId);

  for (const row of state.rows) {
    if (seen.has(row.chatId)) continue;
    seen.add(row.chatId);
    chats.push({
      chat_id: row.chatId,
      title: row.chatTitle,
      message_count: row.messageCount,
      output_path: row.outputPath,
      format: row.format,
      is_current: false,
    });
  }

  return chats;
}

async function listTopics(
  source: ExportSource | null,
  stateDbPath: string | undefined,
): Promise<TopicListEntry[]> {
  const metadata = source?.metadata();
  const currentTopics = source ? await source.listTopics() : [];
  const state: StateExportList = stateDbPath
    ? readStateExports(stateDbPath)
    : { rows: [] };
  const topics: TopicListEntry[] = currentTopics.map((topic) => ({
    topic_id: topic.topicId,
    label: topic.label,
    message_count: topic.messageCount,
    is_current: true,
  }));
  const seen = new Set<number | null>(
    currentTopics.map((topic) => topic.topicId),
  );

  if (metadata?.chatId) {
    for (const row of state.rows) {
      if (row.chatId !== metadata.chatId) continue;
      if (seen.has(row.topicId)) continue;
      seen.add(row.topicId);
      topics.push({
        topic_id: row.topicId,
        label: row.topicId === null ? "Entire group" : `Topic #${row.topicId}`,
        message_count: row.messageCount,
        is_current: false,
      });
    }
  }

  return topics;
}

function threadWarning(metadata: SourceMetadata): string | undefined {
  if (metadata.capabilities.threads === "native") return undefined;
  if (metadata.capabilities.ids === "synthetic") {
    return "This export has synthetic message IDs; thread reconstruction is limited and may contain only the requested message.";
  }
  if (metadata.capabilities.threads === "none") {
    return "This export has no thread metadata; only the requested message is returned.";
  }
  return "Thread reconstruction is approximate because the export only contains reply_to_id fields.";
}

async function collectForPrompt(
  source: ExportSource,
  queries: readonly string[],
  limit: number,
): Promise<McpMessage[]> {
  const collected = new Map<string, McpMessage>();
  for (const query of queries) {
    const result = await source.search(query, { limit, offset: 0 });
    for (const message of result.messages) {
      if (!collected.has(message.id)) collected.set(message.id, message);
    }
  }
  return [...collected.values()]
    .sort((left, right) => {
      const leftDate = left.date ?? "";
      const rightDate = right.date ?? "";
      if (leftDate !== rightDate) return leftDate.localeCompare(rightDate);
      return left.id.localeCompare(right.id);
    })
    .slice(0, MAX_SEARCH_RESULTS);
}

function promptResult(
  description: string,
  text: string,
): GetPromptResult {
  return {
    description,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jobStartResult(job: JobSnapshot): Record<string, unknown> {
  return {
    job_id: job.job_id,
    kind: job.kind,
    status: job.status,
    queue_position: job.queue_position,
    created_at: job.created_at,
    poll_with: "get_job_status",
  };
}

function openJobStore(path: string): SqliteJobStore | undefined {
  try {
    return new SqliteJobStore(path);
  } catch {
    return undefined;
  }
}

export function createMcpServer(
  options: CreateMcpServerOptions,
): McpServerHandle {
  const sources = new SourceManager(options.exportPath);
  const version = options.version ?? readVersion();
  const server = new McpServer(
    { name: SERVER_NAME, version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const stateDbPath = options.stateDbPath;
  const cwd = options.cwd ?? process.cwd();
  const cliPath = options.cliPath ?? defaultCliPath();
  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    ...(stateDbPath === undefined ? {} : { T_PULL_STATE_DB: stateDbPath }),
  };
  const allowPlugins = options.allowPlugins === true;
  const allowArbitraryPaths = options.allowArbitraryPaths === true;

  const checkPlugins = (input: {
    formatter?: string;
    formatter_options?: unknown;
  }): void => {
    if (
      !allowPlugins &&
      (input.formatter !== undefined || input.formatter_options !== undefined)
    ) {
      throw new CliToolError(
        "Formatter plugins are disabled. Start the MCP server with --allow-plugins to enable them.",
      );
    }
  };

  const checkFreePath = (value: string | undefined, label: string): void => {
    if (value && value.trim()) resolveToolPath(value, label, cwd);
  };

  const checkConfigScopedPath = (
    value: string | undefined,
    label: string,
  ): void => {
    if (!value || !value.trim()) return;
    if (allowArbitraryPaths) resolveToolPath(value, label, cwd);
    else resolveConfigScopedPath(value, label, cwd);
  };

  const checkExportPaths = (input: ExportToolInput): void => {
    checkPlugins(input);
    checkFreePath(input.output, "output");
    checkFreePath(input.media_dir, "media_dir");
    checkConfigScopedPath(input.profiles, "profiles");
    checkConfigScopedPath(input.preset_rules, "preset_rules");
    checkConfigScopedPath(input.redactions, "redactions");
  };

  const checkPushPaths = (input: PushToolInput): void => {
    checkFreePath(input.input, "input");
    checkFreePath(input.embeddings_file, "embeddings_file");
  };

  const jobStore =
    options.readOnly || stateDbPath === undefined
      ? undefined
      : openJobStore(stateDbPath);

  const jobs = options.readOnly
    ? null
    : new JobManager({
        cliPath,
        cwd,
        env,
        store: jobStore,
        activateExport: async (outputPath, result) => {
          if (result.format === "plugin" || result.preset !== undefined) {
            return {
              updated: false,
              error:
                "MCP cannot use plugin or preset outputs as chat exports. " +
                "Start the server with --export pointing at a normal export.",
            };
          }
          try {
            await sources.switchTo(outputPath);
            return { updated: true };
          } catch (error) {
            return { updated: false, error: errorMessage(error) };
          }
        },
      });

  const close = async (): Promise<void> => {
    if (jobs) await jobs.close();
    jobStore?.close();
    await sources.close();
  };

  server.server.onclose = () => {
    void close().catch(() => undefined);
  };

  const guarded = async (
    callback: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    try {
      return await callback();
    } catch (error) {
      return errorResult(safeToolError(error));
    }
  };

  const requireJobs = (): JobManager => {
    if (!jobs) {
      throw new CliToolError(
        "This MCP server was started in read-only mode; export and push tools are disabled.",
      );
    }
    return jobs;
  };

  const cliJson = <T>(command: string, args: string[]): Promise<T> =>
    runCliJson<T>(cliPath, command, args, { cwd, env });

  server.registerTool(
    "list_exports",
    {
      title: "List exports",
      description:
        "List completed and running exports from the state database, always including the current export. Use start_export to create a new export and make it active.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      guarded(async () =>
        textResult(
          await sources.useOptional((source) =>
            listExports(source, stateDbPath),
          ),
        ),
      ),
  );

  server.registerTool(
    "describe_export",
    {
      title: "Describe export",
      description:
        "Describe the current export: chat metadata, format capabilities, warnings, message count and date range.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      guarded(async () =>
        sources.use((source) => {
          const metadata = currentMetadata(source);
          return textResult({
            ...metadata,
            warnings: metadata.capabilities.warnings,
          });
        }),
      ),
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description:
        "Search message text and sender names. SQLite uses full-text search when available; JSONL, TOON and Markdown use a case-insensitive scan. Returns at most 50 messages.",
      inputSchema: {
        query: z.string().describe("Text to search for; must not be empty."),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Maximum results, clamped to 1-50. Default 20."),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Result offset for pagination."),
        since: z
          .string()
          .optional()
          .describe("Inclusive start date, YYYY-MM-DD or ISO 8601."),
        until: z
          .string()
          .optional()
          .describe("Inclusive end date, YYYY-MM-DD or ISO 8601."),
        sender: z
          .string()
          .optional()
          .describe("Sender name (case-insensitive) or sender ID."),
        thread_root_id: z
          .string()
          .optional()
          .describe("Restrict results to a thread root message ID."),
      },
      annotations: TOOL_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () =>
        sources.use(async (source) => {
          const query = input.query.trim();
          if (!query) return errorResult("The query must not be empty.");
          const limit = clampInt(input.limit, 20, 1, MAX_SEARCH_RESULTS);
          const offset = clampInt(input.offset, 0, 0, Number.MAX_SAFE_INTEGER);
          const result = await source.search(query, {
            limit,
            offset,
            ...(input.since ? { since: input.since } : {}),
            ...(input.until ? { until: input.until } : {}),
            ...(input.sender ? { sender: input.sender } : {}),
            ...(input.thread_root_id
              ? { threadRootId: input.thread_root_id }
              : {}),
          });
          const messages = truncateMessages(result.messages);
          const hasMore = result.hasMore;
          return textResult({
            messages,
            has_more: hasMore,
            next_offset: hasMore ? offset + messages.length : null,
            ...(result.total !== undefined ? { total: result.total } : {}),
          });
        }),
      ),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get message",
      description:
        "Return one message by ID. Markdown exports use synthetic md-000001 IDs.",
      inputSchema: {
        id: z.string().min(1).describe("Message ID returned by search or context."),
      },
      annotations: TOOL_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () =>
        sources.use(async (source) => {
          const message = await source.getMessage(input.id);
          if (!message) return errorResult("Message not found.");
          return textResult(truncateMessage(message));
        }),
      ),
  );

  server.registerTool(
    "get_context",
    {
      title: "Get message context",
      description:
        "Return messages around one message. At most 10 messages before and 10 after are returned, plus the target.",
      inputSchema: {
        id: z.string().min(1).describe("Target message ID."),
        before: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Messages before the target, clamped to 0-10. Default 5."),
        after: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Messages after the target, clamped to 0-10. Default 5."),
      },
      annotations: TOOL_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () =>
        sources.use(async (source) => {
          const message = await source.getMessage(input.id);
          if (!message) return errorResult("Message not found.");
          const before = clampInt(input.before, 5, 0, 10);
          const after = clampInt(input.after, 5, 0, 10);
          const messages = await source.getContext(input.id, before, after);
          return textResult({
            messages: truncateMessages(messages),
            before,
            after,
          });
        }),
      ),
  );

  server.registerTool(
    "get_thread",
    {
      title: "Get thread",
      description:
        "Return messages in a thread, rooted at the requested ID when possible. Returns at most 100 messages and includes a warning for approximate thread data.",
      inputSchema: {
        id: z.string().min(1).describe("Thread root or any message in the thread."),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Maximum messages, clamped to 1-100. Default 50."),
      },
      annotations: TOOL_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () =>
        sources.use(async (source) => {
          const message = await source.getMessage(input.id);
          if (!message) return errorResult("Message not found.");
          const limit = clampInt(input.limit, 50, 1, 100);
          const messages = await source.getThread(input.id, limit);
          const warning = threadWarning(currentMetadata(source));
          return textResult({
            messages: truncateMessages(messages),
            ...(warning ? { warning } : {}),
          });
        }),
      ),
  );

  server.registerTool(
    "list_chats",
    {
      title: "List chats",
      description:
        "List the current chat and distinct chats recorded in the read-only state database.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      guarded(async () =>
        textResult(
          await sources.useOptional((source) =>
            listChats(source, stateDbPath),
          ),
        ),
      ),
  );

  server.registerTool(
    "list_topics",
    {
      title: "List topics",
      description:
        "List the current topic and topics recorded for the same chat in the state database.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      guarded(async () =>
        textResult(
          await sources.useOptional((source) =>
            listTopics(source, stateDbPath),
          ),
        ),
      ),
  );

  if (jobs) {
    server.registerTool(
      "list_telegram_chats",
      {
        title: "List Telegram chats",
      description:
        "Connect to Telegram with the saved session and list groups available to the account. Use this before start_export. Requires saved credentials and a signed-in session.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional case-insensitive filter on id, title or username."),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Maximum chats to return, clamped to 1-500. Default 200."),
      },
      annotations: READ_ONLY_NETWORK_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () => {
        const chats = await cliJson<
          Array<{
            id: string;
            title: string;
            username: string | null;
            archived: boolean;
            is_forum: boolean;
          }>
        >("list-chats", ["--json"]);
        const query = input.query?.trim().toLowerCase();
        const filtered = query
          ? chats.filter(
              (chat) =>
                chat.id.toLowerCase().includes(query) ||
                chat.title.toLowerCase().includes(query) ||
                (chat.username ?? "").toLowerCase().includes(query),
            )
          : chats;
        const limit = clampInt(input.limit, 200, 1, 500);
        return textResult({
          chats: filtered.slice(0, limit),
          total: filtered.length,
          limited: filtered.length > limit,
        });
      }),
  );

  server.registerTool(
    "list_telegram_topics",
    {
      title: "List Telegram topics",
      description:
        "Connect to Telegram and list forum topics for one group. Use the chat id, @username or exact title accepted by start_export.",
      inputSchema: {
        chat: z
          .string()
          .min(1)
          .describe("Group id, @username or exact title."),
      },
      annotations: READ_ONLY_NETWORK_ANNOTATIONS,
    },
    async (input) =>
      guarded(async () =>
        textResult(
          await cliJson<Record<string, unknown>>("list-topics", [
            "--chat",
            input.chat,
            "--json",
          ]),
        ),
      ),
    );
  }

  if (jobs) {
    server.registerTool(
      "list_profiles",
      {
        title: "List export profiles",
        description:
          "List named export profiles from the profiles file. Use a profile name with start_export to apply its defaults.",
        inputSchema: {
          profiles: z
            .string()
            .optional()
            .describe(
              "Optional profiles file path. Defaults to the configured file. Must be inside the t-pull config directory unless the server was started with --allow-arbitrary-paths.",
            ),
        },
        annotations: TOOL_ANNOTATIONS,
      },
      async (input) =>
        guarded(async () => {
          const args = ["--json"];
          if (input.profiles?.trim()) {
            checkConfigScopedPath(input.profiles, "profiles");
            args.push("--profiles", input.profiles);
          }
          return textResult(await cliJson<unknown[]>("list-profiles", args));
        }),
    );

    server.registerTool(
      "start_export",
      {
        title: "Start export",
        description:
          "Start a background Telegram export using the saved t-pull session. The job writes to disk and returns a job id immediately; poll get_job_status. Pass dry_run: true to preview the exact CLI argv without starting a job. Formatter plugins are disabled unless the server was started with --allow-plugins. A successful export becomes the active export for search/context/thread tools when MCP can read its format.",
        inputSchema: {
          chat: z
            .string()
            .optional()
            .describe("Group id, @username or exact title. Required unless profile provides it."),
          output: z
            .string()
            .optional()
            .describe(
              "Output file or chunked folder. Defaults to the configured output directory. Must not point into a protected system location.",
            ),
          format: z
            .enum(["toon", "jsonl", "markdown", "sqlite"])
            .optional()
            .describe("Output format. Default comes from config/profile."),
          fields: z
            .union([z.array(z.string()), z.string()])
            .optional()
            .describe("Field list or comma-separated fields. 'all' is accepted."),
          compression: z
            .enum(["none", "zstd"])
            .optional()
            .describe("Compression mode; ignored for SQLite."),
          threading: z
            .enum(["flat", "nested", "both"])
            .optional()
            .describe("Threading mode."),
          topic: z
            .number()
            .int()
            .optional()
            .describe("Forum topic id. 1 is General; omit for the whole group."),
          since: z.string().optional().describe("Inclusive start date YYYY-MM-DD."),
          until: z.string().optional().describe("Inclusive end date YYYY-MM-DD."),
          limit: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum messages to export."),
          overwrite: z
            .boolean()
            .optional()
            .describe("Replace an existing final output."),
          max_tokens: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Enable chunking with this token budget."),
          no_chunk: z.boolean().optional().describe("Disable chunking."),
          tokenizer: z
            .enum(["o200k", "cl100k", "claude", "gemini", "generic"])
            .optional()
            .describe("Tokenizer profile for chunking."),
          safety_margin: z
            .number()
            .int()
            .min(0)
            .max(50)
            .optional()
            .describe("Chunk budget safety margin percentage."),
          chunk_overlap: z
            .number()
            .int()
            .min(0)
            .max(10)
            .optional()
            .describe("Messages repeated between chunks."),
          resume: z.boolean().optional().describe("Resume an unfinished export."),
          restart: z
            .boolean()
            .optional()
            .describe("Discard an unfinished export and start over."),
          incremental: z
            .boolean()
            .optional()
            .describe("Append new messages to an existing completed output."),
          fast: z
            .boolean()
            .optional()
            .describe("Use the opt-in fast fetch strategy."),
          redact: z
            .enum(["none", "basic", "strict"])
            .optional()
            .describe("Best-effort text redaction mode."),
          redact_ids: z
            .enum(["none", "hash", "placeholder"])
            .optional()
            .describe("Sender ID redaction mode."),
          redactions: z
            .string()
            .optional()
            .describe(
              "Redaction map path. Must be inside the t-pull config directory unless the server was started with --allow-arbitrary-paths.",
            ),
          media: z
            .enum(["none", "photos", "all"])
            .optional()
            .describe("Media download mode."),
          media_types: z
            .union([z.array(z.string()), z.string()])
            .optional()
            .describe("Media types: photo, video, audio, document."),
          media_max_size: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum declared media size in bytes."),
          media_dir: z
            .string()
            .optional()
            .describe(
              "Media directory path. Must not point into a protected system location.",
            ),
          profile: z
            .string()
            .optional()
            .describe("Named profile to apply."),
          profiles: z
            .string()
            .optional()
            .describe(
              "Profiles file path; requires profile. Must be inside the t-pull config directory unless the server was started with --allow-arbitrary-paths.",
            ),
          preset: z
            .enum(["none", "qa", "decisions", "action-items"])
            .optional()
            .describe("Structured extraction preset."),
          preset_rules: z
            .string()
            .optional()
            .describe(
              "Preset rules override file. Must be inside the t-pull config directory unless the server was started with --allow-arbitrary-paths.",
            ),
          formatter: z
            .string()
            .optional()
            .describe(
              "Formatter plugin module. Plugins execute with full trust and are disabled unless the server was started with --allow-plugins.",
            ),
          formatter_options: z
            .union([z.string(), z.record(z.string(), z.unknown())])
            .optional()
            .describe(
              "Formatter plugin options as JSON or an object. Requires formatter and is disabled unless the server was started with --allow-plugins.",
            ),
          quiet: z.boolean().optional().describe("Suppress human progress."),
          dry_run: z
            .boolean()
            .optional()
            .describe(
              "Preview the exact CLI arguments for this job without starting it. No job is created.",
            ),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      async (input) =>
        guarded(async () => {
          if (!input.chat?.trim() && !input.profile?.trim()) {
            return errorResult(
              "Provide chat, or a profile that contains chat.",
            );
          }
          checkExportPaths(input as ExportToolInput);
          const args = buildExportArgs(input as ExportToolInput);
          if (input.dry_run) {
            return textResult({
              dry_run: true,
              kind: "export",
              command: "export",
              args,
            });
          }
          const job = requireJobs().start("export", args);
          return textResult(jobStartResult(job));
        }),
    );

    server.registerTool(
      "start_push",
      {
        title: "Start Qdrant push",
        description:
          "Start a background Qdrant push for an existing JSONL or SQLite export. The job runs with the saved t-pull session, writes to disk and returns a job id immediately; poll get_job_status. Pass dry_run: true to preview the exact CLI argv without starting a job.",
        inputSchema: {
          input: z
            .string()
            .min(1)
            .describe(
              "JSONL or SQLite export path. Must not point into a protected system location.",
            ),
          collection: z.string().min(1).describe("Qdrant collection name."),
          embeddings: z
            .enum(["openai", "ollama", "none"])
            .describe("Embedding provider."),
          target: z
            .literal("qdrant")
            .optional()
            .describe("Push target. Only qdrant is supported."),
          qdrant_url: z.string().optional().describe("Qdrant URL."),
          embedding_model: z.string().optional().describe("Embedding model."),
          embedding_url: z.string().optional().describe("Embedding endpoint URL."),
          embedding_dimensions: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Expected embedding dimensions."),
          embeddings_file: z
            .string()
            .optional()
            .describe(
              "Precomputed embeddings file. Must not point into a protected system location.",
            ),
          batch_size: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Batch size."),
          limit: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Maximum messages to push."),
          chat_id: z.string().optional().describe("Override chat id in payload."),
          chat_title: z.string().optional().describe("Override chat title in payload."),
          recreate: z
            .boolean()
            .optional()
            .describe("Recreate the Qdrant collection before pushing."),
          quiet: z.boolean().optional().describe("Suppress human progress."),
          dry_run: z
            .boolean()
            .optional()
            .describe(
              "Preview the exact CLI arguments for this job without starting it. No job is created.",
            ),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      async (input) =>
        guarded(async () => {
          checkPushPaths(input as PushToolInput);
          const args = buildPushArgs(input as PushToolInput);
          if (input.dry_run) {
            return textResult({
              dry_run: true,
              kind: "push",
              command: "push",
              args,
            });
          }
          const job = requireJobs().start("push", args);
          return textResult(jobStartResult(job));
        }),
    );

    server.registerTool(
      "get_job_status",
      {
        title: "Get job status",
        description:
          "Return one background export/push job, including progress, warnings, result and whether the active export was switched. Omit job_id for the latest job.",
        inputSchema: {
          job_id: z
            .string()
            .optional()
            .describe("Job id returned by start_export or start_push."),
        },
        annotations: TOOL_ANNOTATIONS,
      },
      async (input) =>
        guarded(async () => {
          const manager = requireJobs();
          const job = input.job_id
            ? manager.get(input.job_id)
            : manager.latest();
          if (!job) return errorResult("No job found.");
          return textResult(job);
        }),
    );

    server.registerTool(
      "cancel_job",
      {
        title: "Cancel job",
        description:
          "Cancel a queued or running export/push job. A running job receives SIGINT and keeps its partial output.",
        inputSchema: {
          job_id: z.string().min(1).describe("Job id to cancel."),
        },
        annotations: LOCAL_WRITE_ANNOTATIONS,
      },
      async (input) =>
        guarded(async () => {
          const job = requireJobs().cancel(input.job_id);
          if (!job) return errorResult("Job not found.");
          return textResult(job);
        }),
    );

    server.registerTool(
      "list_jobs",
      {
        title: "List jobs",
        description:
          "List background export and push jobs, including persisted jobs from earlier MCP server runs.",
        inputSchema: EMPTY_INPUT,
        annotations: TOOL_ANNOTATIONS,
      },
      async () =>
        guarded(async () => textResult({ jobs: requireJobs().list() })),
    );
  }

  server.registerResource(
    "exports",
    "t-pull://exports",
    {
      title: "Exports",
      description: "Completed and running exports, always including the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const exports = await sources.useOptional((source) =>
        listExports(source, stateDbPath),
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(exports),
          },
        ],
      };
    },
  );

  server.registerResource(
    "export-metadata",
    "t-pull://export/metadata",
    {
      title: "Export metadata",
      description: "Metadata and capabilities of the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const metadata = await sources.use((source) => currentMetadata(source));
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(metadata),
          },
        ],
      };
    },
  );

  server.registerResource(
    "export-manifest",
    "t-pull://export/manifest",
    {
      title: "Export manifest",
      description:
        "The chunk manifest or JSONL metadata sidecar of the current export, when present.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const document = await sources.use((source) => {
        const documents = sourceDocuments(source);
        return documents?.manifest ?? documents?.sidecar;
      });
      if (document === undefined) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "No manifest or metadata sidecar is available for this export.",
        );
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(document),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_thread",
    {
      title: "Summarize thread",
      description:
        "Fetch a thread and ask the model for a concise summary with source IDs.",
      argsSchema: {
        thread_root_id: z
          .string()
          .min(1)
          .describe("Thread root message ID."),
      },
    },
    async (args) =>
      sources.use(async (source) => {
        const messages = truncateMessages(
          await source.getThread(args.thread_root_id, 100),
        );
        const warning = threadWarning(currentMetadata(source));
        if (messages.length === 0) {
          return promptResult(
            "Summarize a Telegram thread",
            `No messages were found for thread ${args.thread_root_id}.`,
          );
        }
        const text = [
          `Summarize the Telegram thread rooted at ${args.thread_root_id}.`,
          "Be concise. Mention the main topic, outcome and open points.",
          "Every message is prefixed with its source ID in square brackets; cite the source IDs you rely on.",
          ...(warning ? [`Thread note: ${warning}`] : []),
          "",
          promptMessageLines(messages),
        ].join("\n");
        return promptResult("Summarize a Telegram thread", text);
      }),
  );

  server.registerPrompt(
    "find_decisions",
    {
      title: "Find decisions",
      description:
        "Search decision/agreement cues and ask the model to extract decisions with source IDs.",
      argsSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional custom search text instead of decision cues."),
      },
    },
    async (args) =>
      sources.use(async (source) => {
        const queries = args.query?.trim()
          ? [args.query.trim()]
          : ["decision", "decided", "agreement", "agreed", "approve", "approved"];
        const messages = truncateMessages(
          await collectForPrompt(source, queries, 20),
        );
        const body =
          messages.length === 0
            ? "No matching messages were found."
            : promptMessageLines(messages);
        const text = [
          "Extract the decisions and agreements from these Telegram messages.",
          "Return a short list. For each decision include what was decided and cite the source ID in square brackets.",
          "Do not invent decisions that are not supported by the messages.",
          "",
          body,
        ].join("\n");
        return promptResult("Extract decisions from messages", text);
      }),
  );

  server.registerPrompt(
    "extract_action_items",
    {
      title: "Extract action items",
      description:
        "Search action cues and ask the model to extract action items, owners and source IDs.",
      argsSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional custom search text instead of action cues."),
      },
    },
    async (args) =>
      sources.use(async (source) => {
        const queries = args.query?.trim()
          ? [args.query.trim()]
          : ["action", "todo", "task", "deadline", "assign", "follow-up"];
        const messages = truncateMessages(
          await collectForPrompt(source, queries, 20),
        );
        const body =
          messages.length === 0
            ? "No matching messages were found."
            : promptMessageLines(messages);
        const text = [
          "Extract action items from these Telegram messages.",
          "For each item list the action, the owner when stated, and the source ID in square brackets.",
          "If an owner or deadline is not stated, say unknown. Do not invent details.",
          "",
          body,
        ].join("\n");
        return promptResult("Extract action items from messages", text);
      }),
  );

  const handle: McpServerHandle = {
    server,
    get source() {
      return sources.current;
    },
    sources,
    jobs,
    close,
  };
  return handle;
}
