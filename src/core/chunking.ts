import type { Api } from "teleproto";
import {
  jsonlLine,
  markdownBlock,
  markdownHeader,
  toonHeader,
  toonRow,
} from "./render.js";
import { effectiveBudget } from "./tokenizer.js";
import type { TokenCounter } from "./tokenizer.js";
import {
  outputExtension,
  type Compression,
  type ExportFormat,
  type ExportSettings,
} from "./types.js";
import type { OutputRecord } from "./writers.js";

export function chunkFileName(
  index: number,
  format: ExportFormat,
  compression: Compression,
): string {
  return `chunk-${String(index).padStart(3, "0")}${outputExtension(format, compression)}`;
}

export function chunkHeaderReserve(
  settings: ExportSettings,
  counter: TokenCounter,
): number {
  switch (settings.format) {
    case "jsonl":
      return 0;
    case "markdown":
      return counter.count(markdownHeader(settings, 1)) + 32;
    case "toon":
      return counter.count(toonHeader(settings, 0, 1)) + 32;
    case "sqlite":
      return 0;
  }
}

export function messageCost(
  settings: ExportSettings,
  message: Api.Message,
  record: OutputRecord,
  counter: TokenCounter,
): number {
  switch (settings.format) {
    case "jsonl":
      return counter.count(jsonlLine(record));
    case "markdown":
      return counter.count(markdownBlock(message, settings.fields));
    case "toon":
      return counter.count(
        toonRow({ ...record, text: record.text ?? message.message }, settings.fields),
      );
    case "sqlite":
      return counter.count(
        typeof record.text === "string" ? record.text : message.message,
      );
  }
}

export function effectiveChunkBudget(settings: ExportSettings): number {
  return effectiveBudget(settings.chunking.budget, settings.chunking.safetyMargin);
}
