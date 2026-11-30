import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import { effectiveBudget } from "../../core/tokenizer.js";
import {
  CHUNK_BUDGET_PRESETS,
  DEFAULT_CHUNKING,
  OVERLAP_PRESETS,
  SAFETY_MARGIN_PRESETS,
  TOKEN_PROFILE_OPTIONS,
  formatTokens,
  tokenProfileOption,
  type Account,
  type ChunkingSettings,
  type ExportFormat,
  type TokenProfile,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { TextInput } from "../components/TextInput.js";
import { theme } from "../theme.js";

interface ChunkingScreenProps {
  account: Account;
  format: ExportFormat;
  initial: ChunkingSettings;
  onNext: (settings: ChunkingSettings) => void;
  onBack: () => void;
}

type BudgetChoice = "off" | "custom" | number;

const BUDGET_CHOICES: BudgetChoice[] = ["off", ...CHUNK_BUDGET_PRESETS, "custom"];

type RowKey =
  | "mode"
  | "customBudget"
  | "profile"
  | "margin"
  | "overlap"
  | "continue";

function budgetChoiceLabel(choice: BudgetChoice): string {
  if (choice === "off") return "Off";
  if (choice === "custom") return "Custom";
  return formatTokens(choice);
}

export function ChunkingScreen({
  account,
  format,
  initial,
  onNext,
  onBack,
}: ChunkingScreenProps) {
  const initialChoiceIndex = (() => {
    if (!initial.enabled) return 0;
    const presetIndex = CHUNK_BUDGET_PRESETS.indexOf(initial.budget);
    return presetIndex >= 0 ? presetIndex + 1 : BUDGET_CHOICES.length - 1;
  })();

  const [choiceIndex, setChoiceIndex] = useState(initialChoiceIndex);
  const [customBudget, setCustomBudget] = useState(String(initial.budget));
  const [profile, setProfile] = useState<TokenProfile>(initial.tokenProfile);
  const [profileIndex, setProfileIndex] = useState(
    Math.max(
      0,
      TOKEN_PROFILE_OPTIONS.findIndex((option) => option.key === initial.tokenProfile),
    ),
  );
  const [margin, setMargin] = useState(initial.safetyMargin);
  const [marginIndex, setMarginIndex] = useState(
    Math.max(0, SAFETY_MARGIN_PRESETS.indexOf(initial.safetyMargin)),
  );
  const [overlap, setOverlap] = useState(initial.overlapMessages);
  const [overlapIndex, setOverlapIndex] = useState(
    Math.max(0, OVERLAP_PRESETS.indexOf(initial.overlapMessages)),
  );
  const [row, setRow] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const applicable = format !== "sqlite";
  const choice = BUDGET_CHOICES[choiceIndex] ?? "off";
  const enabled = applicable && choice !== "off";
  const parsedBudget =
    choice === "custom"
      ? Number(customBudget)
      : choice === "off"
        ? initial.budget
        : choice;
  const effective = effectiveBudget(
    Number.isFinite(parsedBudget) && parsedBudget > 0
      ? parsedBudget
      : DEFAULT_CHUNKING.budget,
    margin,
  );
  const profileOption = tokenProfileOption(profile);

  const rows: RowKey[] = ["mode"];
  if (applicable && choice === "custom") rows.push("customBudget");
  rows.push("profile", "margin");
  if (applicable) rows.push("overlap");
  rows.push("continue");

  const safeRow = Math.min(row, rows.length - 1);
  const rowKey = rows[safeRow] ?? "mode";

  useEffect(() => {
    if (row > rows.length - 1) setRow(rows.length - 1);
  }, [row, rows.length]);

  const nextProfile = (): void => {
    const next = TOKEN_PROFILE_OPTIONS[(profileIndex + 1) % TOKEN_PROFILE_OPTIONS.length];
    setProfileIndex((value) => (value + 1) % TOKEN_PROFILE_OPTIONS.length);
    setProfile(next.key);
    setMargin(next.defaultMargin);
    const nextMarginIndex = SAFETY_MARGIN_PRESETS.indexOf(next.defaultMargin);
    setMarginIndex(nextMarginIndex >= 0 ? nextMarginIndex : 0);
  };

  const nextMargin = (): void => {
    const index = (marginIndex + 1) % SAFETY_MARGIN_PRESETS.length;
    setMarginIndex(index);
    setMargin(SAFETY_MARGIN_PRESETS[index]);
  };

  const nextOverlap = (): void => {
    const index = (overlapIndex + 1) % OVERLAP_PRESETS.length;
    setOverlapIndex(index);
    setOverlap(OVERLAP_PRESETS[index]);
  };

  const submit = (): void => {
    if (applicable && choice === "custom") {
      if (!/^\d+$/.test(customBudget) || Number(customBudget) < 128) {
        setError("Custom budget must be a whole number of at least 128 tokens.");
        setRow(rows.indexOf("customBudget"));
        return;
      }
    }
    if (enabled && (!Number.isSafeInteger(parsedBudget) || parsedBudget < 128)) {
      setError("Budget must be a whole number of at least 128 tokens.");
      return;
    }

    setError(null);
    onNext({
      enabled,
      budget: enabled ? (parsedBudget as number) : initial.budget,
      tokenProfile: profile,
      safetyMargin: margin,
      overlapMessages: overlap,
    });
  };

  useInput((input, key) => {
    if (key.upArrow) {
      setRow((value) => (value - 1 + rows.length) % rows.length);
      return;
    }
    if (key.downArrow) {
      setRow((value) => (value + 1) % rows.length);
      return;
    }
    if (key.escape) {
      onBack();
      return;
    }
    if (key.return) {
      if (rowKey === "customBudget") return;
      if (rowKey === "mode") {
        if (!applicable) return;
        const nextIndex = (choiceIndex + 1) % BUDGET_CHOICES.length;
        setChoiceIndex(nextIndex);
        if (BUDGET_CHOICES[nextIndex] === "custom") setRow(1);
        return;
      }
      if (rowKey === "profile") {
        nextProfile();
        return;
      }
      if (rowKey === "margin") {
        nextMargin();
        return;
      }
      if (rowKey === "overlap") {
        nextOverlap();
        return;
      }
      submit();
    }
  });

  return (
    <Layout account={account} hints="↑↓ move · Enter change/continue · Esc back">
      <Text bold color={theme.accent}>
        Token chunking
      </Text>
      <Text dimColor wrap="truncate">
        Split the export under a token budget and write manifest.json for RAG.
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold={rowKey === "mode"} color={rowKey === "mode" ? theme.accent : undefined}>
          {rowKey === "mode" ? "❯" : " "} Chunking:{" "}
          {applicable ? budgetChoiceLabel(choice) : "not applied to SQLite"}
        </Text>

        {applicable && choice === "custom" ? (
          <Box marginLeft={2}>
            <Text dimColor>Budget tokens: </Text>
            <TextInput
              value={customBudget}
              onChange={setCustomBudget}
              focus={rowKey === "customBudget"}
              width={12}
              placeholder="8192"
              onSubmit={() => setRow(rows.indexOf("profile"))}
            />
          </Box>
        ) : null}

        <Text bold={rowKey === "profile"} color={rowKey === "profile" ? theme.accent : undefined}>
          {rowKey === "profile" ? "❯" : " "} Token profile: {profileOption.label} ·{" "}
          {profileOption.accuracy}
        </Text>
        <Box marginLeft={3}>
          <Text dimColor wrap="truncate">
            {profileOption.description}
          </Text>
        </Box>

        <Text bold={rowKey === "margin"} color={rowKey === "margin" ? theme.accent : undefined}>
          {rowKey === "margin" ? "❯" : " "} Safety margin: {margin}%
        </Text>

        {applicable ? (
          <Text bold={rowKey === "overlap"} color={rowKey === "overlap" ? theme.accent : undefined}>
            {rowKey === "overlap" ? "❯" : " "} Overlap: {overlap}{" "}
            {overlap === 1 ? "message" : "messages"}
          </Text>
        ) : null}

        <Box marginTop={1}>
          <Text bold={rowKey === "continue"} color={rowKey === "continue" ? theme.accent : undefined}>
            {rowKey === "continue" ? "❯" : " "} Continue
          </Text>
        </Box>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {applicable ? (
          <>
            <Text dimColor>
              {enabled
                ? `Effective budget: ${formatTokens(effective)} tokens per chunk · manifest.json`
                : "One file. Token estimate is still shown on the result screen."}
            </Text>
            <Text dimColor>
              {overlap > 0
                ? `Each chunk repeats the last ${overlap} ${overlap === 1 ? "message" : "messages"} for context.`
                : "No overlap between chunks."}
            </Text>
          </>
        ) : (
          <Text dimColor>
            SQLite stays one searchable database. The token total is stored in export_meta.
          </Text>
        )}
      </Box>

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
