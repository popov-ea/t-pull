import type { Api } from "teleproto";
import { isMediaEnabled } from "./media.js";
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
  type OutputRecord,
  type ThreadInfo,
} from "./types.js";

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
      return counter.count(toonHeader(settings, 1, 1)) + 32;
    case "sqlite":
      return 0;
    case "plugin":
      // Plugin output is never chunked. The value keeps the switch exhaustive.
      return 0;
  }
}

export function messageCost(
  settings: ExportSettings,
  message: Api.Message,
  record: OutputRecord,
  counter: TokenCounter,
  thread?: ThreadInfo,
): number {
  switch (settings.format) {
    case "jsonl":
      return counter.count(jsonlLine(record));
    case "markdown":
      return counter.count(
        markdownBlock(
          message,
          settings.fields,
          thread,
          settings.threading,
          record,
        ),
      );
    case "toon":
      return counter.count(
        toonRow(
          { ...record, text: record.text ?? message.message },
          settings.fields,
          settings.threading,
          isMediaEnabled(settings.media),
        ),
      );
    case "sqlite":
      return counter.count(
        typeof record.text === "string" ? record.text : message.message,
      );
    case "plugin":
      // Plugin output is never chunked. The value keeps the switch exhaustive.
      return 0;
  }
}

export function effectiveChunkBudget(settings: ExportSettings): number {
  return effectiveBudget(settings.chunking.budget, settings.chunking.safetyMargin);
}
