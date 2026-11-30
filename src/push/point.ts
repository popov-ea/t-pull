import { createHash } from "node:crypto";
import { messageContentHash } from "../core/state.js";
import type { PushMessage, PushSource } from "./input.js";

export interface PushPointPayload {
  chat_id: string;
  chat_title: string | null;
  topic_id: number | null;
  message_id: number;
  date: string | null;
  sender_id?: string;
  sender_name?: string;
  reply_to_id?: number;
  thread_root_id?: number;
  text: string;
  content_hash: string;
  source_format: "jsonl" | "sqlite";
  exported_at: string;
  media_path?: string;
  media_type?: string;
}

export interface PushPoint {
  id: string;
  messageId: number;
  contentHash: string;
  text: string;
  payload: PushPointPayload;
}

/**
 * Stable UUID-shaped point id: sha256("<chat_id>:<message_id>") with RFC
 * 4122 version 5 and variant bits. The same message gets the same point on
 * every machine and every run.
 */
export function pointIdFor(chatId: string, messageId: number): string {
  const digest = createHash("sha256")
    .update(`${chatId}:${messageId}`, "utf8")
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return (
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
    `${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  );
}

/**
 * Canonical content hash for a normalized message. It is the same hash the
 * state store uses for exported messages, computed on the exported text (so
 * a redacted export hashes the redacted text).
 */
export function pushContentHash(message: PushMessage): string {
  return messageContentHash({
    id: message.id,
    // A missing date is part of the canonical input. An empty string keeps
    // the hash stable across runs without changing the shared helper.
    date: message.date ?? "",
    text: message.text,
    replyToId: message.replyToId ?? null,
    editedAt: message.editedAt ?? null,
    senderId: message.senderId ?? null,
  });
}

export function buildPoint(
  source: PushSource,
  message: PushMessage,
  exportedAt: string,
): PushPoint {
  const contentHash = pushContentHash(message);
  return {
    id: pointIdFor(source.chatId, message.id),
    messageId: message.id,
    contentHash,
    text: message.text,
    payload: {
      chat_id: source.chatId,
      chat_title: source.chatTitle,
      topic_id: source.topicId,
      message_id: message.id,
      date: message.date,
      ...(message.senderId === undefined
        ? {}
        : { sender_id: message.senderId }),
      ...(message.senderName === undefined
        ? {}
        : { sender_name: message.senderName }),
      ...(message.replyToId === undefined
        ? {}
        : { reply_to_id: message.replyToId }),
      ...(message.threadRootId === undefined
        ? {}
        : { thread_root_id: message.threadRootId }),
      text: message.text,
      content_hash: contentHash,
      source_format: source.sourceFormat,
      exported_at: exportedAt,
      ...(message.mediaPath === undefined
        ? {}
        : { media_path: message.mediaPath }),
      ...(message.mediaType === undefined
        ? {}
        : { media_type: message.mediaType }),
    },
  };
}
