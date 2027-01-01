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
export interface ExportListEntry {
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

export interface ChatListEntry {
  chat_id: string | null;
  title: string | null;
  message_count: number;
  output_path: string;
  format: string;
  is_current: boolean;
}

export interface TopicListEntry {
  topic_id: number | null;
  label: string;
  message_count: number;
  is_current: boolean;
}

export const TOOL_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const READ_ONLY_NETWORK_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

export const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const LOCAL_WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

export const EMPTY_INPUT = {};
export function textResult(value: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
  };
}

export function errorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

export function safeToolError(error: unknown): string {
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

export function messageText(message: McpMessage): string {
  return truncateMessage(message).text;
}

export function promptMessageLines(messages: readonly McpMessage[]): string {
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

export function currentMetadata(source: ExportSource): SourceMetadata {
  return source.metadata();
}

export function listExports(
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

export function stateEntry(row: StateExportRow, isCurrent: boolean): ExportListEntry {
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

export async function listChats(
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

export async function listTopics(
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

export function threadWarning(metadata: SourceMetadata): string | undefined {
  if (metadata.capabilities.threads === "native") return undefined;
  if (metadata.capabilities.ids === "synthetic") {
    return "This export has synthetic message IDs; thread reconstruction is limited and may contain only the requested message.";
  }
  if (metadata.capabilities.threads === "none") {
    return "This export has no thread metadata; only the requested message is returned.";
  }
  return "Thread reconstruction is approximate because the export only contains reply_to_id fields.";
}

export async function collectForPrompt(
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

export function promptResult(
  description: string,
  text: string,
): GetPromptResult {
  return {
    description,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function jobStartResult(job: JobSnapshot): Record<string, unknown> {
  return {
    job_id: job.job_id,
    kind: job.kind,
    status: job.status,
    queue_position: job.queue_position,
    created_at: job.created_at,
    poll_with: "get_job_status",
  };
}
