import { readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { decode } from "@toon-format/toon";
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
  type SourceDocuments,
  type SourceMetadata,
  type TopicSummary,
} from "./types.js";

interface RawMessage {
  nativeId?: string;
  numericId?: number;
  date?: string;
  senderId?: string;
  senderName?: string;
  text: string;
  replyToId?: string;
  replyToExported?: boolean | null;
  threadRootId?: string;
  editedAt?: string;
  media?: McpMedia;
}

interface ParsedMarkdown {
  messages: RawMessage[];
  title: string | null;
  scope: string | null;
  hasHeaders: boolean;
}

interface Normalization {
  messages: McpMessage[];
  ids: SourceCapabilities["ids"];
  threads: SourceCapabilities["threads"];
  media: boolean;
  warnings: string[];
  fields: string[];
}

interface SidecarInfo {
  value: unknown;
  warning?: string;
}

interface SidecarFields {
  chatId: string | null;
  chatTitle: string | null;
  topicId: number | null;
  fields: string[];
  schemaVersion: number | null;
  threading: string | null;
  compression: string | null;
  redaction: unknown;
  media: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function numericId(value: unknown): { nativeId: string; numericId: number } | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return { nativeId: String(value), numericId: value };
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) {
      return { nativeId: String(parsed), numericId: parsed };
    }
  }
  return null;
}

function decimalString(value: unknown): string | undefined {
  const parsed = numericId(value);
  return parsed?.nativeId;
}

function isoDate(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  return undefined;
}

function booleanValue(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === 1) return true;
  if (value === 0) return false;
  return null;
}

function mediaFromRecord(record: Record<string, unknown>): McpMedia | undefined {
  const type = stringValue(record.media_type);
  const path = stringValue(record.media_path);
  if (!type || !path) return undefined;
  const size =
    typeof record.media_size === "number" && Number.isFinite(record.media_size)
      ? record.media_size
      : 0;
  return {
    type,
    path,
    size,
    mime: stringValue(record.media_mime) ?? "",
    sha256: stringValue(record.media_sha256) ?? "",
  };
}

function rawFromRecord(
  record: Record<string, unknown>,
  context: string,
): RawMessage {
  if (typeof record.text !== "string") {
    throw new McpSourceError(
      `The ${context} export is not a message export: a record has no text field.`,
    );
  }
  const id = numericId(record.id);
  return {
    ...(id ? { nativeId: id.nativeId, numericId: id.numericId } : {}),
    ...(isoDate(record.date) ? { date: isoDate(record.date) } : {}),
    ...(stringValue(record.sender_id)
      ? { senderId: stringValue(record.sender_id) }
      : {}),
    ...(stringValue(record.sender_name)
      ? { senderName: stringValue(record.sender_name) }
      : {}),
    text: record.text,
    ...(decimalString(record.reply_to_id)
      ? { replyToId: decimalString(record.reply_to_id) }
      : {}),
    ...(record.reply_to_exported !== undefined
      ? { replyToExported: booleanValue(record.reply_to_exported) }
      : {}),
    ...(decimalString(record.thread_root_id)
      ? { threadRootId: decimalString(record.thread_root_id) }
      : {}),
    ...(isoDate(record.edited_at) ? { editedAt: isoDate(record.edited_at) } : {}),
    ...(mediaFromRecord(record) ? { media: mediaFromRecord(record) } : {}),
  };
}

function syntheticId(prefix: string, index: number): string {
  return `${prefix}-${String(index + 1).padStart(6, "0")}`;
}

function collectFields(messages: readonly RawMessage[]): string[] {
  const fields = new Set<string>();
  for (const message of messages) {
    if (message.nativeId) fields.add("id");
    if (message.date) fields.add("date");
    if (message.senderId) fields.add("sender_id");
    if (message.senderName) fields.add("sender_name");
    if (message.replyToId) fields.add("reply_to_id");
    if (message.editedAt) fields.add("edited_at");
  }
  return [...fields];
}

function normalizeMessages(
  rawMessages: readonly RawMessage[],
  prefix: string,
  options: { markdown?: boolean } = {},
): Normalization {
  const messages: McpMessage[] = [];
  let nativeCount = 0;
  let hasReply = false;
  let hasThreadRoot = false;
  let hasMedia = false;
  const warnings: string[] = [];

  rawMessages.forEach((raw, index) => {
    const id = raw.nativeId ?? syntheticId(prefix, index);
    if (raw.nativeId) nativeCount += 1;
    if (raw.replyToId) hasReply = true;
    if (raw.threadRootId) hasThreadRoot = true;
    if (raw.media) hasMedia = true;
    messages.push({
      id,
      ...(raw.numericId !== undefined ? { numericId: raw.numericId } : {}),
      ...(raw.date ? { date: raw.date } : {}),
      ...(raw.senderId ? { senderId: raw.senderId } : {}),
      ...(raw.senderName ? { senderName: raw.senderName } : {}),
      text: raw.text,
      ...(raw.replyToId ? { replyToId: raw.replyToId } : {}),
      ...(raw.replyToExported !== undefined
        ? { replyToExported: raw.replyToExported }
        : {}),
      ...(raw.threadRootId ? { threadRootId: raw.threadRootId } : {}),
      ...(raw.editedAt ? { editedAt: raw.editedAt } : {}),
      ...(raw.media ? { media: raw.media } : {}),
    });
  });

  let ids: SourceCapabilities["ids"];
  if (options.markdown) {
    ids = "synthetic";
  } else if (rawMessages.length === 0) {
    ids = "native";
  } else if (nativeCount === rawMessages.length) {
    ids = "native";
  } else {
    ids = "synthetic";
    warnings.push(
      "Some messages have no numeric Message ID; synthetic IDs are used for those messages.",
    );
  }

  let threads: SourceCapabilities["threads"];
  if (options.markdown) {
    threads = "approximate";
  } else if (hasThreadRoot) {
    threads = "native";
  } else if (hasReply) {
    threads = "approximate";
    warnings.push(
      "Threads are reconstructed from reply_to_id and are approximate.",
    );
  } else {
    threads = "none";
  }

  return {
    messages,
    ids,
    threads,
    media: hasMedia,
    warnings,
    fields: collectFields(rawMessages),
  };
}

function parseSidecarInfo(value: unknown): SidecarFields {
  const record = isRecord(value) ? value : {};
  const topicRaw = record.topic_id;
  let topicId: number | null = null;
  if (typeof topicRaw === "number" && Number.isSafeInteger(topicRaw)) {
    topicId = topicRaw;
  } else if (typeof topicRaw === "string" && /^\d+$/.test(topicRaw.trim())) {
    topicId = Number(topicRaw.trim());
  }
  const fields = Array.isArray(record.fields)
    ? record.fields.filter((field): field is string => typeof field === "string")
    : [];
  return {
    chatId: stringValue(record.chat_id) ?? null,
    chatTitle: stringValue(record.chat_title) ?? null,
    topicId,
    fields,
    schemaVersion:
      typeof record.schema_version === "number" &&
      Number.isFinite(record.schema_version)
        ? record.schema_version
        : null,
    threading: stringValue(record.threading) ?? null,
    compression: stringValue(record.compression) ?? null,
    redaction: record.redaction ?? null,
    media: record.media ?? null,
  };
}

function readSidecar(path: string): SidecarInfo {
  const sidecarPath = `${path}.meta.json`;
  let raw: string;
  try {
    raw = readFileSync(sidecarPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { value: null };
    }
    return {
      value: null,
      warning: "The export sidecar could not be read; metadata may be incomplete.",
    };
  }
  try {
    return { value: JSON.parse(raw) as unknown };
  } catch {
    return {
      value: null,
      warning: "The export sidecar is not valid JSON; metadata may be incomplete.",
    };
  }
}

function dateRange(messages: readonly McpMessage[]): {
  firstDate: string | null;
  lastDate: string | null;
} {
  let first: string | null = null;
  let last: string | null = null;
  for (const message of messages) {
    if (!message.date) continue;
    if (first === null || message.date < first) first = message.date;
    if (last === null || message.date > last) last = message.date;
  }
  return { firstDate: first, lastDate: last };
}

function topicLabel(topicId: number | null, label?: string | null): string {
  if (label && label.trim()) return label;
  return topicId === null ? "Entire group" : `Topic #${topicId}`;
}

function parseJsonl(content: string, context: string): RawMessage[] {
  const messages: RawMessage[] = [];
  const lines = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new McpSourceError(
        `The ${context} export is not valid JSONL: line ${index + 1} is not valid JSON.`,
      );
    }
    if (!isRecord(parsed)) {
      throw new McpSourceError(
        `The ${context} export is not valid JSONL: line ${index + 1} is not an object.`,
      );
    }
    messages.push(rawFromRecord(parsed, context));
  }
  return messages;
}

function parseToon(content: string, context: string): RawMessage[] {
  const normalized = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  let parsed: unknown;
  try {
    parsed = decode(normalized);
  } catch {
    throw new McpSourceError(
      `The ${context} export is not valid TOON and could not be decoded.`,
    );
  }
  if (!isRecord(parsed)) {
    throw new McpSourceError(
      `The ${context} export is not a TOON message export.`,
    );
  }
  const records = parsed.messages;
  if (records === undefined) {
    if (content.includes("messages: []")) return [];
    throw new McpSourceError(
      `The ${context} export is not a TOON message export: the messages table is missing.`,
    );
  }
  if (!Array.isArray(records)) {
    throw new McpSourceError(
      `The ${context} export is not a TOON message export: messages is not a table.`,
    );
  }
  return records.map((record, index) => {
    if (!isRecord(record)) {
      throw new McpSourceError(
        `The ${context} export is not a TOON message export: row ${index + 1} is not an object.`,
      );
    }
    return rawFromRecord(record, context);
  });
}

const MARKDOWN_HEADER = /^\*\*(.+?)\*\*(?: · (\d{4}-\d{2}-\d{2} \d{2}:\d{2}))?$/;
const MARKDOWN_DATE_HEADER = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/;
const MARKDOWN_REPLY = /^> Replying to #(\d+)\s*$/;
const MARKDOWN_MISSING_PARENT = /^> \(message #(\d+) was not exported\)\s*$/;
const MARKDOWN_ATTACHMENT = /^Attachment: (.+?) · (.+?) · (.+)$/;

function markdownStampToIso(stamp: string): string {
  return `${stamp.replace(" ", "T")}:00.000Z`;
}

function attachmentSize(value: string): number {
  const match = /^([\d.]+)\s*(B|KB|MB|GB|TB)$/i.exec(value.trim());
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return 0;
  const units: Record<string, number> = {
    B: 1,
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
  };
  return Math.round(amount * (units[match[2].toUpperCase()] ?? 1));
}

function parseMarkdownBlock(block: string): RawMessage | null {
  const lines = block.split("\n");
  let index = 0;
  let senderName: string | undefined;
  let date: string | undefined;

  const header = MARKDOWN_HEADER.exec(lines[0] ?? "");
  if (header) {
    senderName = header[1]?.trim() || undefined;
    if (header[2]) date = markdownStampToIso(header[2]);
    index = 1;
  } else {
    const dateHeader = MARKDOWN_DATE_HEADER.exec(lines[0] ?? "");
    if (dateHeader) {
      date = markdownStampToIso(dateHeader[1]);
      index = 1;
    }
  }

  let replyToId: string | undefined;
  while (index < lines.length) {
    const line = lines[index];
    const reply = MARKDOWN_REPLY.exec(line);
    const missingParent = MARKDOWN_MISSING_PARENT.exec(line);
    if (reply) {
      replyToId = reply[1];
      index += 1;
      continue;
    }
    if (missingParent) {
      replyToId = missingParent[1];
      index += 1;
      continue;
    }
    if (/^>/.test(line)) {
      index += 1;
      continue;
    }
    break;
  }

  const textLines: string[] = [];
  let media: McpMedia | undefined;
  for (; index < lines.length; index += 1) {
    const attachment = MARKDOWN_ATTACHMENT.exec(lines[index]);
    if (attachment && !media) {
      media = {
        type: attachment[1].trim(),
        path: attachment[3].trim(),
        size: attachmentSize(attachment[2]),
        mime: "",
        sha256: "",
      };
      continue;
    }
    textLines.push(lines[index]);
  }
  const text = textLines.join("\n").replace(/\s+$/u, "");

  if (!senderName && !date && !text && !media) return null;
  return {
    ...(senderName ? { senderName } : {}),
    ...(date ? { date } : {}),
    ...(replyToId ? { replyToId } : {}),
    text,
    ...(media ? { media } : {}),
  };
}

function parseMarkdown(content: string): ParsedMarkdown {
  const blocks = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);

  const parsedBlocks: Array<{ raw: RawMessage; headerless: boolean }> = [];
  let title: string | null = null;
  let scope: string | null = null;

  for (const block of blocks) {
    const firstLine = block.split("\n")[0] ?? "";

    if (block === "---" || /^-{3,}$/.test(firstLine.trim())) continue;
    if (/^## Incremental run\b/.test(firstLine)) continue;

    if (parsedBlocks.length === 0) {
      const heading = /^#\s+(.+)$/.exec(firstLine);
      if (heading && block.split("\n").length === 1) {
        title = heading[1].trim();
        continue;
      }
      if (/^> .*· exported /.test(firstLine)) {
        const scopeMatch = /^> (.*?) · exported /.exec(firstLine);
        scope = scopeMatch ? scopeMatch[1].trim() : null;
        continue;
      }
    }

    const headerless = !(
      MARKDOWN_HEADER.test(firstLine) || MARKDOWN_DATE_HEADER.test(firstLine)
    );
    const raw = parseMarkdownBlock(block);
    if (raw) parsedBlocks.push({ raw, headerless });
  }

  const hasHeaders = parsedBlocks.some((block) => !block.headerless);
  const messages: RawMessage[] = [];
  for (const block of parsedBlocks) {
    if (hasHeaders && block.headerless && messages.length > 0) {
      if (!block.raw.text.trim()) continue;
      const previous = messages[messages.length - 1];
      previous.text = previous.text
        ? `${previous.text}\n\n${block.raw.text}`
        : block.raw.text;
      continue;
    }
    messages.push(block.raw);
  }

  return { messages, title, scope, hasHeaders };
}

function markdownFields(messages: readonly RawMessage[]): string[] {
  const fields: string[] = [];
  if (messages.some((message) => message.date)) fields.push("date");
  if (messages.some((message) => message.senderName)) fields.push("sender_name");
  if (messages.some((message) => message.replyToId)) fields.push("reply_to_id");
  return fields;
}

export class TextSource implements ExportSource, SourceDocuments {
  readonly manifest?: unknown;
  readonly sidecar?: unknown;
  private readonly meta: SourceMetadata;
  private readonly messages: McpMessage[];
  private readonly byId: Map<string, McpMessage>;
  private readonly order: Map<string, number>;

  constructor(options: {
    metadata: SourceMetadata;
    messages: McpMessage[];
    manifest?: unknown;
    sidecar?: unknown;
  }) {
    this.meta = options.metadata;
    this.messages = options.messages;
    this.manifest = options.manifest;
    this.sidecar = options.sidecar;
    this.byId = new Map(this.messages.map((message) => [message.id, message]));
    this.order = new Map(this.messages.map((message, index) => [message.id, index]));
  }

  metadata(): SourceMetadata {
    return this.meta;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async search(query: string, options: SearchOptions): Promise<SearchResult> {
    const limit = Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(options.limit)));
    const offset = Math.max(0, Math.trunc(options.offset));
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const since = options.since ? dateOnlySince(options.since) : undefined;
    const until = options.until ? dateOnlyUntil(options.until) : undefined;
    const sender = options.sender?.trim();
    const threadIds = options.threadRootId
      ? this.threadIdSet(options.threadRootId)
      : undefined;

    const matches = this.messages.filter((message) => {
      if (since && (!message.date || message.date < since)) return false;
      if (until && (!message.date || message.date > until)) return false;
      if (sender) {
        const sameName =
          message.senderName?.toLowerCase() === sender.toLowerCase();
        const sameId = message.senderId === sender;
        if (!sameName && !sameId) return false;
      }
      if (threadIds && !threadIds.has(message.id)) return false;
      if (tokens.length > 0) {
        const haystack = `${message.text}\n${message.senderName ?? ""}`.toLowerCase();
        if (!tokens.every((token) => haystack.includes(token))) return false;
      }
      return true;
    });

    const page = matches.slice(offset, offset + limit);
    return {
      messages: page,
      total: matches.length,
      hasMore: offset + page.length < matches.length,
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getMessage(id: string): Promise<McpMessage | null> {
    return this.byId.get(id) ?? null;
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getContext(
    id: string,
    before: number,
    after: number,
  ): Promise<McpMessage[]> {
    const index = this.order.get(id);
    if (index === undefined) return [];
    const safeBefore = Math.min(10, Math.max(0, Math.trunc(before)));
    const safeAfter = Math.min(10, Math.max(0, Math.trunc(after)));
    const start = Math.max(0, index - safeBefore);
    const end = Math.min(this.messages.length, index + safeAfter + 1);
    const context = this.messages.slice(start, end);
    return context.slice(0, MAX_CONTEXT_MESSAGES);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- implements the async Source interface; this method is synchronous
  async getThread(id: string, limit: number): Promise<McpMessage[]> {
    const safeLimit = Math.min(
      MAX_THREAD_MESSAGES,
      Math.max(1, Math.trunc(limit)),
    );
    const target = this.byId.get(id);
    if (!target) return [];
    const ids = this.threadIdSet(id);
    return this.messages
      .filter((message) => ids.has(message.id))
      .slice(0, safeLimit);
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
        label: topicLabel(this.meta.topicId, this.meta.topicLabel),
        messageCount: this.meta.messageCount,
        isCurrent: true,
      },
    ];
  }

  close(): void {
    // Text exports are held in memory. Nothing to release.
  }

  private threadIdSet(rootId: string): Set<string> {
    const target = this.byId.get(rootId);
    const ids = new Set<string>();
    if (!target) {
      // The root may be outside the exported range. Native thread fields still
      // identify its exported descendants; reply-only formats can at least
      // find direct children of the requested id.
      if (this.meta.capabilities.threads === "native") {
        for (const message of this.messages) {
          if (message.threadRootId === rootId || message.id === rootId) {
            ids.add(message.id);
          }
        }
        return ids;
      }
      if (this.meta.capabilities.threads === "approximate") {
        const children = this.childrenByReply();
        const queue = [rootId];
        const seen = new Set<string>();
        while (queue.length > 0) {
          const current = queue.shift() as string;
          if (seen.has(current)) continue;
          seen.add(current);
          for (const child of children.get(current) ?? []) {
            ids.add(child.id);
            if (!seen.has(child.id)) queue.push(child.id);
          }
        }
      }
      return ids;
    }

    if (this.meta.capabilities.threads === "native") {
      const root = target.threadRootId ?? target.id;
      for (const message of this.messages) {
        if (message.threadRootId === root || message.id === root) {
          ids.add(message.id);
        }
      }
      return ids;
    }

    if (this.meta.capabilities.threads === "none") {
      ids.add(target.id);
      return ids;
    }

    // Approximate: walk up to the root by reply links, then collect all
    // descendants. This is honest for structured formats that only have
    // reply_to_id and cannot work for Markdown, where ids are synthetic.
    let root = target;
    const visited = new Set<string>([root.id]);
    for (let depth = 0; depth < 1000; depth += 1) {
      const parent = root.replyToId ? this.byId.get(root.replyToId) : undefined;
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      root = parent;
    }

    const children = this.childrenByReply();
    const queue = [root.id];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      ids.add(current);
      for (const child of children.get(current) ?? []) {
        if (!seen.has(child.id)) queue.push(child.id);
      }
    }
    return ids;
  }

  private childrenByReply(): Map<string, McpMessage[]> {
    const children = new Map<string, McpMessage[]>();
    for (const message of this.messages) {
      if (!message.replyToId) continue;
      const list = children.get(message.replyToId);
      if (list) list.push(message);
      else children.set(message.replyToId, [message]);
    }
    return children;
  }
}

function baseMetadata(options: {
  outputPath: string;
  format: SourceMetadata["format"];
  capabilities: SourceCapabilities;
  messages: McpMessage[];
  chatId: string | null;
  chatTitle: string | null;
  topicId: number | null;
  topicLabel?: string | null;
  threading: string | null;
  compression: string | null;
  fields: string[];
  schemaVersion: number | null;
  redaction: unknown;
  media: unknown;
}): SourceMetadata {
  const range = dateRange(options.messages);
  return {
    chatId: options.chatId,
    chatTitle: options.chatTitle,
    topicId: options.topicId,
    topicLabel: options.topicLabel ?? topicLabel(options.topicId),
    format: options.format,
    threading: options.threading,
    compression: options.compression,
    fields: options.fields,
    messageCount: options.messages.length,
    firstDate: range.firstDate,
    lastDate: range.lastDate,
    schemaVersion: options.schemaVersion,
    redaction: options.redaction,
    media: options.media,
    outputPath: options.outputPath,
    capabilities: options.capabilities,
  };
}

function commonWarnings(normalization: Normalization, extra: string[]): string[] {
  return [
    ...normalization.warnings,
    ...extra,
    textLengthWarning(),
  ];
}

export function createJsonlSource(path: string): TextSource {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw new McpSourceError(`Cannot read the JSONL export: ${path}`);
  }
  const raws = parseJsonl(content, "JSONL");
  if (raws.length === 0) {
    throw new McpSourceError(`The JSONL export contains no messages: ${path}`);
  }
  const sidecarInfo = readSidecar(path);
  const sidecar = parseSidecarInfo(sidecarInfo.value);
  const normalization = normalizeMessages(raws, "jsonl");
  const warnings = commonWarnings(normalization, [
    ...(sidecarInfo.warning ? [sidecarInfo.warning] : []),
  ]);
  const metadata = baseMetadata({
    outputPath: path,
    format: "jsonl",
    capabilities: {
      format: "jsonl",
      ids: normalization.ids,
      threads: normalization.threads,
      search: "scan",
      media: normalization.media,
      chunked: false,
      warnings,
    },
    messages: normalization.messages,
    chatId: sidecar.chatId,
    chatTitle: sidecar.chatTitle,
    topicId: sidecar.topicId,
    threading: sidecar.threading,
    compression: sidecar.compression,
    fields: sidecar.fields.length > 0 ? sidecar.fields : normalization.fields,
    schemaVersion: sidecar.schemaVersion,
    redaction: sidecar.redaction,
    media: sidecar.media,
  });
  return new TextSource({
    metadata,
    messages: normalization.messages,
    ...(sidecarInfo.value !== null ? { sidecar: sidecarInfo.value } : {}),
  });
}

export function createToonSource(path: string): TextSource {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw new McpSourceError(`Cannot read the TOON export: ${path}`);
  }
  if (!content.trim()) {
    throw new McpSourceError(`The TOON export is empty: ${path}`);
  }
  const normalizedContent = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n");
  const raws = parseToon(content, "TOON");
  if (raws.length === 0) {
    throw new McpSourceError(`The TOON export contains no messages: ${path}`);
  }
  const sidecarInfo = readSidecar(path);
  const sidecar = parseSidecarInfo(sidecarInfo.value);
  const normalization = normalizeMessages(raws, "toon");
  const warnings = commonWarnings(normalization, [
    ...(sidecarInfo.warning ? [sidecarInfo.warning] : []),
  ]);
  let title: string | null = null;
  let scope: string | null = null;
  let formatVersion: number | null = null;
  try {
    const decoded = decode(normalizedContent) as unknown;
    if (isRecord(decoded) && isRecord(decoded.meta)) {
      title = stringValue(decoded.meta.group) ?? null;
      scope = stringValue(decoded.meta.scope) ?? null;
      formatVersion =
        typeof decoded.meta.format_version === "number"
          ? decoded.meta.format_version
          : null;
    }
  } catch {
    // parseToon already validated the document; metadata stays unavailable.
  }
  const topicId = sidecar.topicId;
  const metadata = baseMetadata({
    outputPath: path,
    format: "toon",
    capabilities: {
      format: "toon",
      ids: normalization.ids,
      threads: normalization.threads,
      search: "scan",
      media: normalization.media,
      chunked: false,
      warnings,
    },
    messages: normalization.messages,
    chatId: sidecar.chatId,
    chatTitle: sidecar.chatTitle ?? title,
    topicId,
    topicLabel: scope,
    threading: sidecar.threading,
    compression: sidecar.compression,
    fields: sidecar.fields.length > 0 ? sidecar.fields : normalization.fields,
    schemaVersion: sidecar.schemaVersion ?? formatVersion,
    redaction: sidecar.redaction,
    media: sidecar.media,
  });
  return new TextSource({
    metadata,
    messages: normalization.messages,
    ...(sidecarInfo.value !== null ? { sidecar: sidecarInfo.value } : {}),
  });
}

export function createMarkdownSource(path: string): TextSource {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    throw new McpSourceError(`Cannot read the Markdown export: ${path}`);
  }
  if (!content.trim()) {
    throw new McpSourceError(`The Markdown export is empty: ${path}`);
  }
  const parsed = parseMarkdown(content);
  if (parsed.messages.length === 0) {
    throw new McpSourceError(
      `The Markdown export contains no recognizable messages: ${path}`,
    );
  }
  const sidecarInfo = readSidecar(path);
  const sidecar = parseSidecarInfo(sidecarInfo.value);
  const normalization = normalizeMessages(parsed.messages, "md", {
    markdown: true,
  });
  const warnings = commonWarnings(normalization, [
    "Markdown has no native message IDs: IDs are synthetic and stable only for this file. Sender, date and reply fields are best-effort; multi-paragraph messages and thread reconstruction are approximate.",
    ...(parsed.hasHeaders ? [] : ["No sender/date headers were found; message boundaries rely on blank lines."]),
    ...(sidecarInfo.warning ? [sidecarInfo.warning] : []),
  ]);
  const inferredFields = markdownFields(parsed.messages);
  const metadata = baseMetadata({
    outputPath: path,
    format: "markdown",
    capabilities: {
      format: "markdown",
      ids: "synthetic",
      threads: "approximate",
      search: "scan",
      media: normalization.media,
      chunked: false,
      warnings,
    },
    messages: normalization.messages,
    chatId: sidecar.chatId,
    chatTitle: sidecar.chatTitle ?? parsed.title,
    topicId: sidecar.topicId,
    topicLabel: parsed.scope,
    threading: sidecar.threading,
    compression: sidecar.compression,
    fields:
      sidecar.fields.length > 0
        ? sidecar.fields
        : inferredFields.length > 0
          ? inferredFields
          : [],
    schemaVersion: sidecar.schemaVersion,
    redaction: sidecar.redaction,
    media: sidecar.media,
  });
  return new TextSource({
    metadata,
    messages: normalization.messages,
    ...(sidecarInfo.value !== null ? { sidecar: sidecarInfo.value } : {}),
  });
}

interface ManifestChunk {
  index: number;
  file: string;
  overlapMessages: number;
}

function parseManifestChunks(manifest: Record<string, unknown>): ManifestChunk[] {
  const chunksRaw = manifest.chunks;
  if (!Array.isArray(chunksRaw)) {
    throw new McpSourceError(
      "The chunked export manifest has no chunks array.",
    );
  }
  return chunksRaw
    .map((value, position) => {
      if (!isRecord(value)) return null;
      const file = stringValue(value.file);
      if (!file) return null;
      const index =
        typeof value.index === "number" && Number.isFinite(value.index)
          ? value.index
          : position + 1;
      const overlap =
        typeof value.overlap_messages === "number" &&
        Number.isFinite(value.overlap_messages)
          ? Math.max(0, Math.trunc(value.overlap_messages))
          : 0;
      return { index, file, overlapMessages: overlap };
    })
    .filter((chunk): chunk is ManifestChunk => chunk !== null)
    .sort((left, right) => left.index - right.index);
}

export function createChunkedSource(
  folder: string,
  manifest: Record<string, unknown>,
): TextSource {
  const format = stringValue(manifest.format);
  if (format !== "jsonl" && format !== "toon" && format !== "markdown") {
    throw new McpSourceError(
      `The chunked export format is not supported: ${format ?? "missing"}. ` +
        "Supported chunk formats are JSONL, TOON and Markdown.",
    );
  }
  if (stringValue(manifest.compression) === "zstd") {
    throw new McpSourceError(
      "Compressed chunked exports are not supported. Decompress the chunks first.",
    );
  }
  const chunks = parseManifestChunks(manifest);
  if (chunks.length === 0) {
    throw new McpSourceError("The chunked export manifest has no chunk files.");
  }

  const allRaw: RawMessage[] = [];
  const seenIds = new Set<string>();
  let missingStructuredId = false;
  let safeFolder: string;
  try {
    safeFolder = realpathSync(folder);
  } catch {
    safeFolder = resolve(folder);
  }

  for (let position = 0; position < chunks.length; position += 1) {
    const chunk = chunks[position];
    const chunkPath = resolve(safeFolder, chunk.file);
    if (chunkPath !== safeFolder && !chunkPath.startsWith(`${safeFolder}${sep}`)) {
      throw new McpSourceError(
        `The chunked export manifest contains an unsafe chunk path: ${chunk.file}`,
      );
    }
    let realChunkPath: string;
    try {
      realChunkPath = realpathSync(chunkPath);
    } catch {
      realChunkPath = chunkPath;
    }
    if (
      realChunkPath !== safeFolder &&
      !realChunkPath.startsWith(`${safeFolder}${sep}`)
    ) {
      throw new McpSourceError(
        `The chunked export manifest contains an unsafe chunk path: ${chunk.file}`,
      );
    }
    let content: string;
    try {
      content = readFileSync(chunkPath, "utf8");
    } catch {
      throw new McpSourceError(
        `Cannot read chunk file ${chunk.file} from the export folder.`,
      );
    }
    let raws: RawMessage[];
    if (format === "jsonl") {
      raws = parseJsonl(content, "JSONL");
    } else if (format === "toon") {
      raws = parseToon(content, "TOON");
    } else {
      const parsed = parseMarkdown(content);
      if (position > 0 && chunk.overlapMessages > 0) {
        raws = parsed.messages.slice(chunk.overlapMessages);
      } else {
        raws = parsed.messages;
      }
      for (const raw of raws) allRaw.push(raw);
      continue;
    }

    for (const raw of raws) {
      if (raw.nativeId) {
        if (seenIds.has(raw.nativeId)) continue;
        seenIds.add(raw.nativeId);
      } else {
        missingStructuredId = true;
      }
      allRaw.push(raw);
    }
  }

  if (allRaw.length === 0) {
    throw new McpSourceError(
      `The chunked export contains no messages: ${folder}`,
    );
  }

  const prefix = format === "jsonl" ? "jsonl" : format === "toon" ? "toon" : "md";
  const normalization = normalizeMessages(allRaw, prefix, {
    markdown: format === "markdown",
  });
  const exportRaw = isRecord(manifest.export) ? manifest.export : {};
  const topicRaw = exportRaw.topic_id;
  const topicId =
    typeof topicRaw === "number"
      ? topicRaw
      : typeof topicRaw === "string" && /^\d+$/.test(topicRaw.trim())
        ? Number(topicRaw.trim())
        : null;
  const fields = Array.isArray(exportRaw.fields)
    ? exportRaw.fields.filter(
        (field): field is string => typeof field === "string",
      )
    : normalization.fields;
  const chunkWarnings = [
    format === "markdown"
      ? "chunked export; overlap messages deduplicated"
      : missingStructuredId
        ? "chunked export; overlap messages could not be deduplicated without Message IDs"
        : "chunked export; overlap messages deduplicated",
    ...(format === "markdown"
      ? [
          "Markdown has no native message IDs; IDs are synthetic and stable only for this file.",
          "Markdown overlap was skipped by message count; block parsing is approximate.",
        ]
      : []),
  ];
  const capabilitiesWarnings = commonWarnings(
    normalization,
    chunkWarnings,
  );
  const metadata = baseMetadata({
    outputPath: folder,
    format: "chunked",
    capabilities: {
      format: "chunked",
      ids: normalization.ids,
      threads: normalization.threads,
      search: "scan",
      media: normalization.media,
      chunked: true,
      warnings: capabilitiesWarnings,
    },
    messages: normalization.messages,
    chatId: stringValue(exportRaw.group_id) ?? null,
    chatTitle: stringValue(exportRaw.group_title) ?? null,
    topicId,
    topicLabel: stringValue(exportRaw.topic_label) ?? null,
    threading: stringValue(manifest.threading) ?? null,
    compression: stringValue(manifest.compression) ?? null,
    fields,
    schemaVersion:
      typeof manifest.schema_version === "number"
        ? manifest.schema_version
        : null,
    redaction: manifest.redaction ?? null,
    media:
      manifest.media_mode !== undefined
        ? {
            mode: manifest.media_mode,
            dir: manifest.media_dir ?? null,
            files: manifest.media_files ?? null,
            bytes: manifest.media_bytes ?? null,
          }
        : null,
  });
  return new TextSource({
    metadata,
    messages: normalization.messages,
    manifest,
  });
}

