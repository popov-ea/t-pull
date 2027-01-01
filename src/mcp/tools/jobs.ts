import { z } from "zod";
import {
  buildExportArgs,
  buildPushArgs,
  type ExportToolInput,
  type PushToolInput,
} from "../cli.js";
import {
  EMPTY_INPUT,
  LOCAL_WRITE_ANNOTATIONS,
  TOOL_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  errorResult,
  jobStartResult,
  textResult,
} from "../tool-helpers.js";
import type { McpToolContext } from "../tool-context.js";

export function registerJobTools(ctx: McpToolContext): void {
  if (ctx.jobs) {
    ctx.server.registerTool(
      "start_export",
      {
        title: "Start export",
        description:
          "Start a background Telegram export using the full t-pull CLI option set. Returns a job id immediately; poll get_job_status. A successful export becomes the active export for search/context/thread tools when MCP can read its format.",
        inputSchema: {
          chat: z
            .string()
            .optional()
            .describe("Group id, @username or exact title. Required unless profile provides it."),
          output: z
            .string()
            .optional()
            .describe("Output file or chunked folder. Defaults to the configured output directory."),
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
          redactions: z.string().optional().describe("Redaction map path."),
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
          media_dir: z.string().optional().describe("Media directory path."),
          profile: z
            .string()
            .optional()
            .describe("Named profile to apply."),
          profiles: z
            .string()
            .optional()
            .describe("Profiles file path; requires profile."),
          preset: z
            .enum(["none", "qa", "decisions", "action-items"])
            .optional()
            .describe("Structured extraction preset."),
          preset_rules: z
            .string()
            .optional()
            .describe("Preset rules override file."),
          formatter: z
            .string()
            .optional()
            .describe("Formatter plugin module. Plugins execute with full trust."),
          formatter_options: z
            .union([z.string(), z.record(z.string(), z.unknown())])
            .optional()
            .describe("Formatter plugin options as JSON or an object."),
          quiet: z.boolean().optional().describe("Suppress human progress."),
          extra_args: z
            .array(z.string())
            .optional()
            .describe("Additional raw CLI arguments for forward compatibility."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      async (input) =>
        ctx.guarded(async () => {
          if (!input.chat?.trim() && !input.profile?.trim()) {
            return errorResult(
              "Provide chat, or a profile that contains chat.",
            );
          }
          const job = ctx.requireJobs().start(
            "export",
            buildExportArgs(input as ExportToolInput),
          );
          return textResult(jobStartResult(job));
        }),
    );

    ctx.server.registerTool(
      "start_push",
      {
        title: "Start Qdrant push",
        description:
          "Start a background Qdrant push for an existing JSONL or SQLite export. Returns a job id immediately; poll get_job_status.",
        inputSchema: {
          input: z.string().min(1).describe("JSONL or SQLite export path."),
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
            .describe("Precomputed embeddings file."),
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
          extra_args: z
            .array(z.string())
            .optional()
            .describe("Additional raw CLI arguments for forward compatibility."),
        },
        annotations: WRITE_ANNOTATIONS,
      },
      async (input) =>
        ctx.guarded(async () => {
          const job = ctx.requireJobs().start(
            "push",
            buildPushArgs(input as PushToolInput),
          );
          return textResult(jobStartResult(job));
        }),
    );

    ctx.server.registerTool(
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
        ctx.guarded(async () => {
          const manager = ctx.requireJobs();
          const job = input.job_id
            ? manager.get(input.job_id)
            : manager.latest();
          if (!job) return errorResult("No job found.");
          return textResult(job);
        }),
    );

    ctx.server.registerTool(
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
        ctx.guarded(async () => {
          const job = ctx.requireJobs().cancel(input.job_id);
          if (!job) return errorResult("Job not found.");
          return textResult(job);
        }),
    );

    ctx.server.registerTool(
      "list_jobs",
      {
        title: "List jobs",
        description:
          "List background export and push jobs known to this MCP process.",
        inputSchema: EMPTY_INPUT,
        annotations: TOOL_ANNOTATIONS,
      },
      async () =>
        ctx.guarded(async () => textResult({ jobs: ctx.requireJobs().list() })),
    );
  }
}
