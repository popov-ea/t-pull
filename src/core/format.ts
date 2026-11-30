import { Api } from "teleproto";
import type { Field, ThreadInfo } from "./types.js";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatRate(count: number, elapsedMs: number): string {
  if (elapsedMs <= 0) return "0 msg/s";
  const rate = count / (elapsedMs / 1000);
  return `${rate >= 10 ? Math.round(rate) : rate.toFixed(1)} msg/s`;
}

export function formatIsoDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString();
}

export function formatDateOnly(iso: string | undefined): string {
  return iso ? iso.slice(0, 10) : "unknown";
}

export function truncate(value: string, max: number): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, Math.max(0, max - 1))}…`;
}

export function isGeneralTopicMessage(message: Api.Message): boolean {
  const header = message.replyTo;
  if (!(header instanceof Api.MessageReplyHeader) || !header.forumTopic) return true;
  return (header.replyToTopId ?? header.replyToMsgId) === 1;
}

export function senderDisplayName(message: Api.Message): string | undefined {
  const sender = message.sender;
  if (sender instanceof Api.User) {
    const name = [sender.firstName, sender.lastName].filter(Boolean).join(" ").trim();
    return name || sender.username || undefined;
  }
  if (sender instanceof Api.Channel || sender instanceof Api.Chat) {
    return sender.title || undefined;
  }
  return undefined;
}

export function formatMessage(
  message: Api.Message,
  selected: Set<Field>,
  thread?: ThreadInfo,
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {
    text: message.message,
  };
  if (selected.has("id")) result.id = message.id;
  if (selected.has("date")) result.date = formatIsoDate(message.date);
  if (selected.has("sender_id") && message.senderId) {
    result.sender_id = message.senderId.toString();
  }
  if (selected.has("sender_name")) {
    const name = senderDisplayName(message);
    if (name) result.sender_name = name;
  }
  if (selected.has("reply_to_id") && message.replyToMsgId !== undefined) {
    result.reply_to_id = message.replyToMsgId;
  }
  if (selected.has("edited_at") && message.editDate) {
    result.edited_at = formatIsoDate(message.editDate);
  }
  if (thread) {
    if (!("reply_to_id" in result)) result.reply_to_id = thread.replyToId;
    result.reply_to_exported = thread.replyToExported;
    result.thread_root_id = thread.threadRootId;
  }
  return result;
}
