import { decode } from "@toon-format/toon";
import type { OutputRecord } from "./types.js";

/**
 * Shared TOON header and row parsing for incremental export support.
 *
 * Incremental planning (incremental.ts) and the TOON formatter's merge
 * (formatters.ts) read the same line-level grammar but surface problems
 * differently: planning reports an unavailable or unsafe plan, the formatter
 * throws. The helpers here only classify lines and decode values; each
 * caller keeps its own validation and error strings.
 */

export type ToonHeader =
  | { readonly kind: "empty" }
  | {
      readonly kind: "table";
      /** Raw count text from the header, not yet validated as a number. */
      readonly declaredCount: string;
      readonly fields: string[];
    };

/**
 * Classifies a single TOON line as an empty table header (`messages: []`), a
 * table header (`messages[<count>]{<field,...>}:`) or a non-header line
 * (null). The declared count stays raw text so callers can apply their own
 * numeric validation.
 */
export function parseToonHeaderLine(line: string): ToonHeader | null {
  if (/^messages:\s*\[\]\s*$/.test(line)) return { kind: "empty" };
  const match = /^messages\[(\d+)\]\{([^}]*)\}:\s*$/.exec(line);
  if (!match) return null;
  return {
    kind: "table",
    declaredCount: match[1],
    fields: match[2].split(",").filter(Boolean),
  };
}

/**
 * Index of the first line that could open the messages table, or -1 when the
 * document has no such line.
 */
export function findMessagesHeaderIndex(lines: readonly string[]): number {
  return lines.findIndex((line) => /^messages(?:\[|:)/.test(line));
}

/**
 * Decodes the document meta block (the lines before the messages header).
 * Throws when the block cannot be decoded or has no meta object; callers
 * decide how to surface that failure.
 */
export function decodeToonMeta(metaText: string): Record<string, unknown> {
  const decoded = decode(metaText) as { meta?: unknown };
  const meta = decoded?.meta;
  if (!meta || typeof meta !== "object") throw new Error("missing meta");
  return meta as Record<string, unknown>;
}

/** Non-empty rows of the messages table after its header line. */
export function toonRows(
  lines: readonly string[],
  headerIndex: number,
): string[] {
  return lines.slice(headerIndex + 1).filter((line) => line.length > 0);
}

/**
 * Decodes a single TOON row against the table's field list. Returns null
 * when the row is empty, the table has no fields or the row cannot be
 * decoded.
 */
export function decodeToonRow(
  fields: readonly string[],
  row: string | undefined,
): OutputRecord | null {
  if (!row || fields.length === 0) return null;
  const header = `messages[1]{${fields.join(",")}}:`;
  try {
    const decoded = decode(`${header}\n${row}\n`) as {
      messages?: unknown;
    };
    const messages = decoded?.messages;
    if (!Array.isArray(messages) || messages.length !== 1) return null;
    const value = messages[0];
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as OutputRecord;
  } catch {
    return null;
  }
}
