import { encode } from "@toon-format/toon";
import type { Api } from "teleproto";
import { formatIsoDate, senderDisplayName } from "./format.js";
import type { ExportSettings, Field } from "./types.js";
import type { OutputRecord } from "./writers.js";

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

export function markdownBlock(message: Api.Message, fields: Field[]): string {
  const showDate = fields.includes("date");
  const showSender = fields.includes("sender_name");
  const showReply = fields.includes("reply_to_id");
  const iso = formatIsoDate(message.date);
  const stamp = `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;

  const headerParts: string[] = [];
  if (showSender) {
    headerParts.push(`**${senderDisplayName(message) ?? "Unknown sender"}**`);
  }
  if (showDate) headerParts.push(stamp);
  const header = headerParts.join(" · ");

  const reply =
    showReply && message.replyToMsgId !== undefined
      ? `> Replying to #${message.replyToMsgId}\n`
      : "";
  const text = message.message.replace(/\s+$/u, "");

  return `${header ? `${header}\n` : ""}${reply}${text}\n\n`;
}

export function toonFields(fields: Field[]): string[] {
  return ["text", ...fields];
}

export function toonNormalized(record: OutputRecord, fields: Field[]): OutputRecord {
  const normalized: OutputRecord = { text: record.text ?? "" };
  for (const field of fields) {
    normalized[field] = record[field] ?? null;
  }
  return normalized;
}

export function toonRow(record: OutputRecord, fields: Field[]): string {
  const encoded = encode({ rows: [toonNormalized(record, fields)] });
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

export function toonTableHeader(fields: Field[], messageCount: number): string {
  return `messages[${messageCount}]{${toonFields(fields).join(",")}}:`;
}

export function toonHeader(
  settings: ExportSettings,
  messageCount: number,
  chunkIndex?: number,
): string {
  const messages =
    messageCount === 0
      ? "messages: []"
      : toonTableHeader(settings.fields, messageCount);
  return `${toonMeta(settings, messageCount, chunkIndex)}\n${messages}\n`;
}
