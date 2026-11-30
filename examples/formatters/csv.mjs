// Example third-party formatter plugin for telegram-export.
//
// A plugin installed from npm can import the public contract by subpath:
//
//   import { defineFormatter } from "telegram-export/formatter";
//
// This repository example imports the built output directly so it runs from a
// checkout without publishing. Run `npm run build` first.
//
// Plugins execute with full trust inside the exporter process. Never install a
// formatter you would not run yourself, and never log message text or options.
import { defineFormatter } from "../../dist/public/formatter.js";

export const apiVersion = 1;
export const name = "csv";

const DEFAULT_COLUMNS = [
  "id",
  "date",
  "sender_id",
  "sender_name",
  "reply_to_id",
  "thread_root_id",
  "text",
];

const COLUMN_VALUES = {
  id: (message) => message.id,
  date: (message) => message.date,
  text: (message) => message.text,
  sender_id: (message) => message.senderId,
  sender_name: (message) => message.senderName,
  reply_to_id: (message) => message.replyToId,
  reply_to_exported: (message) =>
    message.replyToExported === null || message.replyToExported === undefined
      ? undefined
      : message.replyToExported,
  thread_root_id: (message) => message.threadRootId,
  edited_at: (message) => message.editedAt,
  media_type: (message) => message.media?.type,
  media_path: (message) => message.media?.path,
  media_size: (message) => message.media?.size,
  media_mime: (message) => message.media?.mime,
  media_sha256: (message) => message.media?.sha256,
};

function columnValue(message, column) {
  const read = COLUMN_VALUES[column];
  return read ? read(message) : undefined;
}

/** RFC 4180 quoting: quote fields with separators, quotes or line breaks. */
function escapeCsv(value, separator) {
  if (value === undefined || value === null) return "";
  const text = String(value);
  if (
    text.includes('"') ||
    text.includes(separator) ||
    text.includes("\n") ||
    text.includes("\r")
  ) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function normalizeOptions(options) {
  const config =
    typeof options === "object" && options !== null && !Array.isArray(options)
      ? options
      : {};
  const separator =
    typeof config.separator === "string" && config.separator.length > 0
      ? config.separator
      : ",";
  const columns =
    Array.isArray(config.columns) && config.columns.length > 0
      ? config.columns.map((column) => String(column))
      : DEFAULT_COLUMNS;
  return { separator, columns };
}

export function create(context, options) {
  const { separator, columns } = normalizeOptions(options);
  return {
    async init() {
      await context.write(`${columns.join(separator)}\n`);
    },
    async onBatch(messages) {
      if (messages.length === 0) return;
      const lines = messages.map((message) =>
        columns
          .map((column) => escapeCsv(columnValue(message, column), separator))
          .join(separator),
      );
      await context.write(`${lines.join("\n")}\n`);
    },
    async finalize() {
      // The exporter closes and renames the partial file.
    },
  };
}

export default defineFormatter({ apiVersion, name, create });
