import { encode } from "@toon-format/toon";
import type { Api } from "teleproto";
import { formatBytes, formatIsoDate, senderDisplayName } from "./format.js";
import { MEDIA_FIELDS, isMediaEnabled } from "./media.js";
import type {
  ExportSettings,
  Field,
  OutputRecord,
  ParentPreview,
  ThreadInfo,
  ThreadingMode,
} from "./types.js";

export function topicLabel(settings: ExportSettings): string {
  if (settings.topicId === null) return "Entire group";
  return settings.topicLabel ?? `Topic #${settings.topicId}`;
}

export function jsonlLine(record: OutputRecord): string {
  return `${JSON.stringify(record)}\n`;
}

export function markdownHeader(settings: ExportSettings, chunkIndex?: number): string {
  const part = chunkIndex !== undefined ? ` · part ${chunkIndex}` : "";
  return [
    `# ${settings.group.title}`,
    "",
    `> ${topicLabel(settings)} · exported ${new Date().toISOString()}${part}`,
    "",
    "",
  ].join("\n");
}

function markdownStamp(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function markdownHeaderLine(
  fields: Field[],
  senderName: string | undefined,
  iso: string | undefined,
): string {
  const parts: string[] = [];
  if (fields.includes("sender_name")) {
    parts.push(`**${senderName ?? "Unknown sender"}**`);
  }
  if (fields.includes("date") && iso) parts.push(markdownStamp(iso));
  return parts.join(" · ");
}

function markdownQuote(preview: ParentPreview, fields: Field[]): string {
  const header = markdownHeaderLine(fields, preview.senderName, preview.date);
  const quoted = preview.text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return header ? `> ${header}\n${quoted}\n` : `${quoted}\n`;
}

export function markdownBlock(
  message: Api.Message,
  fields: Field[],
  thread?: ThreadInfo,
  threading: ThreadingMode = "flat",
  record?: OutputRecord,
): string {
  const showReply = fields.includes("reply_to_id");
  const iso = formatIsoDate(message.date);
  // The formatter writes the (possibly redacted) record. Fall back to the
  // message only for callers that do not pass one; formatMessage always sets
  // text, so non-redacted output is unchanged.
  const senderName =
    typeof record?.sender_name === "string"
      ? record.sender_name
      : senderDisplayName(message);
  const header = markdownHeaderLine(fields, senderName, iso);

  let reply = "";
  if (threading === "flat") {
    if (showReply && message.replyToMsgId !== undefined) {
      reply = `> Replying to #${message.replyToMsgId}\n`;
    }
  } else if (threading === "both" && message.replyToMsgId !== undefined) {
    reply = `> Replying to #${message.replyToMsgId}\n`;
  }

  let quote = "";
  if (threading !== "flat") {
    if (thread?.replyToExported === false && thread.replyToId !== null) {
      quote = `> (message #${thread.replyToId} was not exported)\n`;
    } else if (thread?.parent) {
      quote = markdownQuote(thread.parent, fields);
    }
  }

  const body = typeof record?.text === "string" ? record.text : message.message;
  const text = body.replace(/\s+$/u, "");
  const attachment = markdownAttachment(record);
  const content = attachment
    ? text
      ? `${text}\n${attachment}`
      : attachment
    : text;
  return `${header ? `${header}\n` : ""}${reply}${quote}${content}\n\n`;
}

function markdownAttachment(record?: OutputRecord): string {
  if (!record) return "";
  const type = record.media_type;
  const path = record.media_path;
  const size = record.media_size;
  if (
    typeof type !== "string" ||
    typeof path !== "string" ||
    typeof size !== "number"
  ) {
    return "";
  }
  return `Attachment: ${type} · ${formatBytes(size)} · ${path}`;
}

export function toonFields(
  fields: Field[],
  threading: ThreadingMode = "flat",
  media = false,
): string[] {
  const names: string[] = ["text", ...fields];
  if (threading !== "flat") {
    if (!names.includes("reply_to_id")) names.push("reply_to_id");
    names.push("reply_to_exported", "thread_root_id");
  }
  if (media) names.push(...MEDIA_FIELDS);
  return names;
}

export function toonNormalized(
  record: OutputRecord,
  fields: Field[],
  threading: ThreadingMode = "flat",
  media = false,
): OutputRecord {
  const normalized: OutputRecord = {};
  for (const field of toonFields(fields, threading, media)) {
    const value = field === "text" ? (record.text ?? "") : record[field];
    normalized[field] = value ?? null;
  }
  return normalized;
}

export function toonRow(
  record: OutputRecord,
  fields: Field[],
  threading: ThreadingMode = "flat",
  media = false,
): string {
  const encoded = encode({
    rows: [toonNormalized(record, fields, threading, media)],
  });
  const lines = encoded.split("\n");
  return lines.length > 1 ? `${lines.slice(1).join("\n")}\n` : "";
}

export function toonMeta(
  settings: ExportSettings,
  messageCount: number,
  chunkIndex?: number,
): string {
  const meta: Record<string, string | number> = {
    group: settings.group.title,
    scope: topicLabel(settings),
    exported_at: new Date().toISOString(),
    format_version: 1,
    message_count: messageCount,
  };
  if (chunkIndex !== undefined) meta.chunk_index = chunkIndex;
  return encode({ meta });
}

export function toonTableHeader(
  fields: Field[],
  messageCount: number,
  threading: ThreadingMode = "flat",
  media = false,
): string {
  return `messages[${messageCount}]{${toonFields(fields, threading, media).join(",")}}:`;
}

export function toonHeader(
  settings: ExportSettings,
  messageCount: number,
  chunkIndex?: number,
): string {
  const messages =
    messageCount === 0
      ? "messages: []"
      : toonTableHeader(
          settings.fields,
          messageCount,
          settings.threading,
          isMediaEnabled(settings.media),
        );
  return `${toonMeta(settings, messageCount, chunkIndex)}\n${messages}\n`;
}
