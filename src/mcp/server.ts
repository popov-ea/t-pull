import { readFileSync } from "node:fs";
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
import { openExportSource } from "./source.js";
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
  exportPath: string;
  stateDbPath?: string;
  version?: string;
}

export interface McpServerHandle {
  server: McpServer;
  source: ExportSource;
}

export const SERVER_NAME = "telegram-export";

export const SERVER_INSTRUCTIONS =
  "This server is read-only. It exposes one existing telegram-export output at a time. " +
  "Start with describe_export and respect its capabilities and warnings. Prefer " +
  "search_messages and then get_context or get_thread for a specific result. " +
  "Markdown exports have synthetic IDs and approximate threads; never assume they " +
  "have stable Telegram message IDs. Media metadata may be listed, but media file " +
  "contents are never available.";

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
  if (error instanceof McpSourceError || error instanceof McpError) {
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
  source: ExportSource,
  stateDbPath: string | undefined,
): ExportListEntry[] {
  const metadata = currentMetadata(source);
  const state: StateExportList = stateDbPath
    ? readStateExports(stateDbPath)
    : { rows: [] };
  const entries: ExportListEntry[] = [];
  let currentMatched = false;

  for (const row of state.rows) {
    const isCurrent =
      !currentMatched && isCurrentPath(row.outputPath, metadata.outputPath);
    if (isCurrent) currentMatched = true;
    entries.push(stateEntry(row, isCurrent));
  }

  if (!currentMatched) {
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
  source: ExportSource,
  stateDbPath: string | undefined,
): Promise<ChatListEntry[]> {
  const current = (await source.listChats())[0];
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
  source: ExportSource,
  stateDbPath: string | undefined,
): Promise<TopicListEntry[]> {
  const metadata = currentMetadata(source);
  const currentTopics = await source.listTopics();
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

  if (metadata.chatId) {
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

export function createMcpServer(
  options: CreateMcpServerOptions,
): McpServerHandle {
  const source = openExportSource(options.exportPath);
  const version = options.version ?? readVersion();
  const server = new McpServer(
    { name: SERVER_NAME, version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  // Closing the transport also releases the underlying SQLite handle, while
  // explicit source.close() calls remain safe and idempotent.
  server.server.onclose = () => {
    source.close();
  };
  const stateDbPath = options.stateDbPath;

  const guarded = async (
    callback: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    try {
      return await callback();
    } catch (error) {
      return errorResult(safeToolError(error));
    }
  };

  server.registerTool(
    "list_exports",
    {
      title: "List exports",
      description:
        "List completed and running exports from the read-only state database, always including the current export. Use the output_path with a new server process to open another export.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () => guarded(async () => textResult(listExports(source, stateDbPath))),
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
      guarded(async () => {
        const metadata = currentMetadata(source);
        return textResult({
          ...metadata,
          warnings: metadata.capabilities.warnings,
        });
      }),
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
      guarded(async () => {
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
      guarded(async () => {
        const message = await source.getMessage(input.id);
        if (!message) return errorResult("Message not found.");
        return textResult(truncateMessage(message));
      }),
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
      guarded(async () => {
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
      guarded(async () => {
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
    async () => guarded(async () => textResult(await listChats(source, stateDbPath))),
  );

  server.registerTool(
    "list_topics",
    {
      title: "List topics",
      description:
        "List the current topic and topics recorded for the same chat in the read-only state database.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () => guarded(async () => textResult(await listTopics(source, stateDbPath))),
  );

  server.registerResource(
    "exports",
    "telegram-export://exports",
    {
      title: "Exports",
      description: "Completed and running exports, always including the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(listExports(source, stateDbPath)),
        },
      ],
    }),
  );

  server.registerResource(
    "export-metadata",
    "telegram-export://export/metadata",
    {
      title: "Export metadata",
      description: "Metadata and capabilities of the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(currentMetadata(source)),
        },
      ],
    }),
  );

  server.registerResource(
    "export-manifest",
    "telegram-export://export/manifest",
    {
      title: "Export manifest",
      description:
        "The chunk manifest or JSONL metadata sidecar of the current export, when present.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const documents = sourceDocuments(source);
      const document = documents?.manifest ?? documents?.sidecar;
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
    async (args) => {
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
    },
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
    async (args) => {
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
    },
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
    async (args) => {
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
    },
  );

  return { server, source };
}
