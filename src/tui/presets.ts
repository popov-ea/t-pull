import type { PresetSelection } from "../core/presets.js";
import type { Compression } from "../core/types.js";

/**
 * TUI-only presentation helpers for structured presets. The core presets
 * module intentionally keeps names and rules only; labels and output-path
 * validation are interactive concerns.
 */

export const PRESET_LABELS: Readonly<Record<PresetSelection, string>> =
  Object.freeze({
    none: "None",
    qa: "QA pairs",
    decisions: "Decisions",
    "action-items": "Action items",
  });

export const PRESET_SELECTION_OPTIONS: readonly PresetSelection[] = [
  "none",
  "qa",
  "decisions",
  "action-items",
];

export const PRESET_DESCRIPTIONS: Readonly<Record<PresetSelection, string>> =
  Object.freeze({
    none: "Export messages as selected by the format and fields screens.",
    qa:
      "Question-answer pairs with source message IDs. Uses explicit replies " +
      "first, then the next non-question message within the configured gap.",
    decisions:
      "Messages matching decision cues, with a context window and source IDs.",
    "action-items":
      "Messages matching action cues, with an optional assignee, context and " +
      "source IDs.",
  });

export function presetLabel(selection: PresetSelection): string {
  return PRESET_LABELS[selection] ?? "None";
}

/** The CLI-compatible suffix for a preset output path. */
export function presetOutputSuffix(compression: Compression): string {
  return compression === "zstd" ? ".jsonl.zst" : ".jsonl";
}

export function isPresetOutputPath(
  output: string,
  compression: Compression,
): boolean {
  return output.toLowerCase().endsWith(presetOutputSuffix(compression));
}
