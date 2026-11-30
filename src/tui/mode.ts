import type {
  ChunkingSettings,
  Compression,
  ExportFormat,
} from "../core/types.js";

export type ExportMode = "full" | "incremental";

export interface IncrementalSupportInput {
  format: ExportFormat;
  compression: Compression;
  chunking: ChunkingSettings;
}

/**
 * Why incremental append cannot be offered for the current settings, or
 * `null` when it can. Mirrors supportsIncremental() without needing a chat.
 */
export function incrementalUnsupportedReason(
  input: IncrementalSupportInput,
): string | null {
  if (input.chunking.enabled) {
    return "Chunking is enabled. Turn chunking off to append to a single-file output.";
  }
  if (input.compression !== "none") {
    return "Compression is enabled. Set compression to None to append to an uncompressed output.";
  }
  if (
    input.format !== "jsonl" &&
    input.format !== "toon" &&
    input.format !== "markdown" &&
    input.format !== "sqlite"
  ) {
    return `Incremental append is not available for ${input.format} outputs.`;
  }
  return null;
}
