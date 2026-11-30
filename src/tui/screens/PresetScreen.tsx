import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { describeError } from "../../core/errors.js";
import {
  PRESET_SELECTIONS,
  loadPresetRules,
  resolvePresetRulesPath,
  type PresetRules,
  type PresetSelection,
} from "../../core/presets.js";
import {
  compressionLabel,
  type Account,
  type Compression,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import {
  PRESET_DESCRIPTIONS,
  PRESET_LABELS,
  presetLabel,
} from "../presets.js";
import { theme } from "../theme.js";

interface PresetScreenProps {
  account: Account;
  initial: PresetSelection;
  /** Rules override path (empty means the default or environment path). */
  rulesPath: string;
  /** Current export compression. Presets can use None or Zstandard. */
  initialCompression?: Compression;
  /**
   * The loaded rules are returned only when a preset is selected. The App
   * builds the PresetSettings, including the rules hash, from them.
   */
  onNext: (
    selection: PresetSelection,
    compression: Compression,
    rules?: PresetRules,
  ) => void;
  onBack: () => void;
}

type RowKey = "preset" | "compression" | "continue";

const COMPRESSIONS: readonly Compression[] = ["none", "zstd"];

const PRESET_OPTIONS = PRESET_SELECTIONS.map(
  (value) => PRESET_LABELS[value],
).join(" · ");

const COMPRESSION_OPTIONS = COMPRESSIONS.map(
  (value) => compressionLabel(value),
).join(" · ");

const DATASET_NOTE =
  "Presets produce a single JSONL dataset: a header with a system prompt, " +
  "then one item per extraction. They ignore Fields, Format and Threading " +
  "and cannot be chunked, resumed or extended incrementally.";

const RULES_NOTE =
  "Rules can be overridden in that JSON file; the path is not edited here.";

function rowsFor(selection: PresetSelection): RowKey[] {
  return [
    "preset",
    ...(selection === "none" ? [] : (["compression"] as const)),
    "continue",
  ];
}

function nextValue<T>(values: readonly T[], current: T): T {
  const index = values.indexOf(current);
  return values[(index + 1) % values.length] ?? values[0];
}

export function PresetScreen({
  account,
  initial,
  rulesPath,
  initialCompression = "none",
  onNext,
  onBack,
}: PresetScreenProps) {
  const [selection, setSelection] = useState<PresetSelection>(initial);
  const [compression, setCompression] =
    useState<Compression>(initialCompression);
  const [cursor, setCursor] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const { rows } = useTerminalSize();
  // The note, rules path and an error all have to stay visible at 24 rows.
  const compact = rows < 30;
  const terminalRows = rowsFor(selection);
  const rowIndex = Math.min(cursor, terminalRows.length - 1);
  const rowKey = terminalRows[rowIndex] ?? "preset";
  const effectiveRulesPath = resolvePresetRulesPath(rulesPath);
  const presetSelected = selection !== "none";

  const cycleSelection = (): void => {
    const next = nextValue(PRESET_SELECTIONS, selection);
    setSelection(next);
    setError(null);
    setCursor((value) =>
      Math.min(value, Math.max(0, rowsFor(next).length - 1)),
    );
  };

  const toggleCompression = (): void => {
    setCompression((value) => (value === "zstd" ? "none" : "zstd"));
    setError(null);
  };

  const submit = (): void => {
    if (!presetSelected) {
      onNext("none", compression);
      return;
    }

    let rules: PresetRules;
    try {
      rules = loadPresetRules(effectiveRulesPath);
    } catch (failure) {
      setError(describeError(failure).message);
      return;
    }
    setError(null);
    onNext(selection, compression, rules);
  };

  useInput((input, key) => {
    if (key.upArrow) {
      setCursor(
        (value) =>
          (Math.min(value, terminalRows.length - 1) -
            1 +
            terminalRows.length) %
          terminalRows.length,
      );
      return;
    }
    if (key.downArrow) {
      setCursor(
        (value) =>
          (Math.min(value, terminalRows.length - 1) + 1) % terminalRows.length,
      );
      return;
    }
    if (key.escape) {
      onBack();
      return;
    }
    if (key.return) {
      if (rowKey === "preset") cycleSelection();
      else if (rowKey === "compression") toggleCompression();
      else submit();
      return;
    }
    if (input === " ") {
      if (rowKey === "preset") cycleSelection();
      else if (rowKey === "compression") toggleCompression();
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      if (rowKey === "preset") cycleSelection();
      else if (rowKey === "compression") toggleCompression();
    }
  });

  const presetFocused = rowKey === "preset";
  const compressionFocused = rowKey === "compression";
  const continueFocused = rowKey === "continue";

  return (
    <Layout
      account={account}
      hints="↑↓ move · Enter/Space change · ←→ cycle · Esc back"
    >
      <Text bold color={theme.accent}>
        Preset
      </Text>
      <Text dimColor wrap={compact ? "truncate" : "wrap"}>
        {compact
          ? "Structured extraction replaces the normal transcript."
          : "Structured extraction replaces the normal transcript for this export. Choose None to keep the normal export."}
      </Text>

      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Box>
          <Text
            bold={presetFocused}
            color={presetFocused ? theme.accent : undefined}
            wrap="truncate"
          >
            {presetFocused ? "❯" : " "} Preset: {presetLabel(selection)}
          </Text>
          <Text dimColor wrap="truncate">
            {` (${PRESET_OPTIONS})`}
          </Text>
        </Box>

        {presetSelected ? (
          <Box>
            <Text
              bold={compressionFocused}
              color={compressionFocused ? theme.accent : undefined}
              wrap="truncate"
            >
              {compressionFocused ? "❯" : " "} Compression:{" "}
              {compressionLabel(compression)}
            </Text>
            <Text dimColor wrap="truncate">
              {` (${COMPRESSION_OPTIONS})`}
            </Text>
          </Box>
        ) : null}

        <Box marginTop={compact ? 0 : 1}>
          <Text
            bold={continueFocused}
            color={continueFocused ? theme.accent : undefined}
          >
            {continueFocused ? "❯" : " "} Continue
          </Text>
        </Box>
      </Box>

      <Box marginTop={compact ? 0 : 1}>
        <Text dimColor wrap="wrap">
          {PRESET_DESCRIPTIONS[selection]}
        </Text>
      </Box>

      <Box marginTop={compact ? 0 : 1}>
        <Text dimColor wrap="wrap">
          {DATASET_NOTE}
        </Text>
      </Box>

      <Box marginTop={compact ? 0 : 1} flexDirection="column">
        <Text wrap="wrap">
          <Text dimColor>Rules: </Text>
          {effectiveRulesPath}
        </Text>
        <Text dimColor wrap="wrap">
          {RULES_NOTE}
          {presetSelected ? "" : " They are only used with a preset."}
        </Text>
      </Box>

      {error ? (
        <Box marginTop={compact ? 0 : 1}>
          <Text color={theme.danger} wrap="wrap">
            {error}
          </Text>
        </Box>
      ) : null}
    </Layout>
  );
}
