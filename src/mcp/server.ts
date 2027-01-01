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

import {
  TOOL_ANNOTATIONS,
  READ_ONLY_NETWORK_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  LOCAL_WRITE_ANNOTATIONS,
  EMPTY_INPUT,
  textResult,
  errorResult,
  safeToolError,
  messageText,
  promptMessageLines,
  currentMetadata,
  listExports,
  stateEntry,
  listChats,
  listTopics,
  threadWarning,
  collectForPrompt,
  promptResult,
  errorMessage,
  jobStartResult,
  type ExportListEntry,
  type ChatListEntry,
  type TopicListEntry,
} from "./tool-helpers.js";

import type { McpToolContext } from "./tool-context.js";
import { registerExportListingTools } from "./tools/exports.js";
import { registerReadTools } from "./tools/read.js";
import { registerJobTools } from "./tools/jobs.js";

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
  "Media metadata may be listed, but media file contents are never available.";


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
  const jobs = options.readOnly
    ? null
    : new JobManager({
        cliPath,
        cwd,
        env,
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

  const ctx: McpToolContext = {
    server,
    sources,
    stateDbPath,
    jobs,
    guarded,
    requireJobs,
    cliJson,
  };

  registerExportListingTools(ctx);

  registerReadTools(ctx);

  registerJobTools(ctx);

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
