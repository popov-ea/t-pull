import {
  ErrorCode,
  McpError,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  sourceDocuments,
  truncateMessage,
  truncateMessages,
} from "../types.js";
import {
  collectForPrompt,
  currentMetadata,
  listExports,
  promptMessageLines,
  promptResult,
  threadWarning,
} from "../tool-helpers.js";
import type { McpToolContext } from "../tool-context.js";

export function registerResourceAndPromptTools(ctx: McpToolContext): void {
  ctx.server.registerResource(
    "exports",
    "t-pull://exports",
    {
      title: "Exports",
      description: "Completed and running exports, always including the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const exports = await ctx.sources.useOptional((source) =>
        listExports(source, ctx.stateDbPath),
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

  ctx.server.registerResource(
    "export-metadata",
    "t-pull://export/metadata",
    {
      title: "Export metadata",
      description: "Metadata and capabilities of the current export.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const metadata = await ctx.sources.use((source) => currentMetadata(source));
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

  ctx.server.registerResource(
    "export-manifest",
    "t-pull://export/manifest",
    {
      title: "Export manifest",
      description:
        "The chunk manifest or JSONL metadata sidecar of the current export, when present.",
      mimeType: "application/json",
    },
    async (uri): Promise<ReadResourceResult> => {
      const document = await ctx.sources.use((source) => {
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

  ctx.server.registerPrompt(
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
      ctx.sources.use(async (source) => {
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

  ctx.server.registerPrompt(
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
      ctx.sources.use(async (source) => {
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

  ctx.server.registerPrompt(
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
      ctx.sources.use(async (source) => {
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
}
