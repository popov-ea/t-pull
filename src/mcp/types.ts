export type SourceFormat = "sqlite" | "jsonl" | "toon" | "markdown" | "chunked";

export interface SourceCapabilities {
  format: SourceFormat;
  ids: "native" | "synthetic" | "none";
  threads: "native" | "approximate" | "none";
  search: "fts" | "scan";
  media: boolean;
  chunked: boolean;
  warnings: string[];
}

export interface SourceMetadata {
  chatId: string | null;
  chatTitle: string | null;
  topicId: number | null;
  topicLabel?: string | null;
  format: string;
  threading: string | null;
  compression: string | null;
  fields: string[];
  messageCount: number;
  firstDate: string | null;
  lastDate: string | null;
  schemaVersion: number | null;
  redaction: unknown | null;
  media: unknown | null;
  outputPath: string;
  capabilities: SourceCapabilities;
}

export interface McpMedia {
  type: string;
  path: string;
  size: number;
  mime: string;
  sha256: string;
}

export interface McpMessage {
  /** Numeric Telegram ids are decimal strings; parsed text exports may use synthetic ids. */
  id: string;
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
  /** Set when text exceeded the MCP response limit and was cut. */
  truncated?: boolean;
}

export interface SearchOptions {
  limit: number;
  offset: number;
  since?: string;
  until?: string;
  sender?: string;
  threadRootId?: string;
}

export interface SearchResult {
  messages: McpMessage[];
  total?: number;
  hasMore: boolean;
}

export interface ChatSummary {
  chatId: string | null;
  title: string | null;
  messageCount: number;
  outputPath: string;
  format: string;
}

export interface TopicSummary {
  topicId: number | null;
  label: string;
  messageCount: number;
  isCurrent?: boolean;
}

export interface ExportSource {
  metadata(): SourceMetadata;
  search(query: string, options: SearchOptions): Promise<SearchResult>;
  getMessage(id: string): Promise<McpMessage | null>;
  getContext(id: string, before: number, after: number): Promise<McpMessage[]>;
  getThread(id: string, limit: number): Promise<McpMessage[]>;
  listChats(): Promise<ChatSummary[]>;
  listTopics(): Promise<TopicSummary[]>;
  close(): void;
}

/** Internal documents exposed as MCP resources when present. */
export interface SourceDocuments {
  readonly manifest?: unknown;
  readonly sidecar?: unknown;
}

export const MAX_TEXT_CHARACTERS = 4000;
export const MAX_SEARCH_RESULTS = 50;
export const MAX_CONTEXT_MESSAGES = 21;
export const MAX_THREAD_MESSAGES = 100;

export class McpSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpSourceError";
  }
}

export function truncateMessage(message: McpMessage): McpMessage {
  if (message.text.length <= MAX_TEXT_CHARACTERS) return message;
  return {
    ...message,
    text: message.text.slice(0, MAX_TEXT_CHARACTERS),
    truncated: true,
  };
}

export function truncateMessages(messages: readonly McpMessage[]): McpMessage[] {
  return messages.map(truncateMessage);
}

export function sourceDocuments(source: ExportSource): SourceDocuments | null {
  const candidate = source as ExportSource & Partial<SourceDocuments>;
  if (candidate.manifest !== undefined || candidate.sidecar !== undefined) {
    return {
      ...(candidate.manifest !== undefined ? { manifest: candidate.manifest } : {}),
      ...(candidate.sidecar !== undefined ? { sidecar: candidate.sidecar } : {}),
    };
  }
  return null;
}

export function textLengthWarning(): string {
  return `Message text is truncated to ${MAX_TEXT_CHARACTERS} characters in MCP responses.`;
}

export function clampInt(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const integer = Math.trunc(value);
  return Math.min(maximum, Math.max(minimum, integer));
}

export function dateOnlySince(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T00:00:00.000Z`;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString();
}

export function dateOnlyUntil(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T23:59:59.999Z`;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? trimmed : new Date(parsed).toISOString();
}
