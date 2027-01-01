import { z } from "zod";
import {
  MAX_SEARCH_RESULTS,
  clampInt,
  truncateMessage,
  truncateMessages,
} from "../types.js";
import {
  EMPTY_INPUT,
  READ_ONLY_NETWORK_ANNOTATIONS,
  TOOL_ANNOTATIONS,
  currentMetadata,
  errorResult,
  listChats,
  listTopics,
  textResult,
  threadWarning,
} from "../tool-helpers.js";
import type { McpToolContext } from "../tool-context.js";

export function registerReadTools(ctx: McpToolContext): void {
  ctx.server.registerTool(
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
      ctx.guarded(async () =>
        ctx.sources.use(async (source) => {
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

  ctx.server.registerTool(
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
      ctx.guarded(async () =>
        ctx.sources.use(async (source) => {
          const message = await source.getMessage(input.id);
          if (!message) return errorResult("Message not found.");
          return textResult(truncateMessage(message));
        }),
      ),
  );

  ctx.server.registerTool(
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
      ctx.guarded(async () =>
        ctx.sources.use(async (source) => {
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

  ctx.server.registerTool(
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
      ctx.guarded(async () =>
        ctx.sources.use(async (source) => {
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

  ctx.server.registerTool(
    "list_chats",
    {
      title: "List chats",
      description:
        "List the current chat and distinct chats recorded in the read-only state database.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      ctx.guarded(async () =>
        textResult(
          await ctx.sources.useOptional((source) =>
            listChats(source, ctx.stateDbPath),
          ),
        ),
      ),
  );

  ctx.server.registerTool(
    "list_topics",
    {
      title: "List topics",
      description:
        "List the current topic and topics recorded for the same chat in the state database.",
      inputSchema: EMPTY_INPUT,
      annotations: TOOL_ANNOTATIONS,
    },
    async () =>
      ctx.guarded(async () =>
        textResult(
          await ctx.sources.useOptional((source) =>
            listTopics(source, ctx.stateDbPath),
          ),
        ),
      ),
  );

  if (ctx.jobs) {
    ctx.server.registerTool(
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
      ctx.guarded(async () => {
        const chats = await ctx.cliJson<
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

  ctx.server.registerTool(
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
      ctx.guarded(async () =>
        textResult(
          await ctx.cliJson<Record<string, unknown>>("list-topics", [
            "--chat",
            input.chat,
            "--json",
          ]),
        ),
      ),
    );
  }

  if (ctx.jobs) {
    ctx.server.registerTool(
      "list_profiles",
      {
        title: "List export profiles",
        description:
          "List named export profiles from the profiles file. Use a profile name with start_export to apply its defaults.",
        inputSchema: {
          profiles: z
            .string()
            .optional()
            .describe("Optional profiles file path. Defaults to the configured file."),
        },
        annotations: TOOL_ANNOTATIONS,
      },
      async (input) =>
        ctx.guarded(async () => {
          const args = ["--json"];
          if (input.profiles?.trim()) args.push("--profiles", input.profiles);
          return textResult(await ctx.cliJson<unknown[]>("list-profiles", args));
        }),
    );
  }
}
