import { Box, Text, useInput } from "ink";
import { useState } from "react";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import type { ExportMode } from "../mode.js";
import { theme } from "../theme.js";

interface ModeScreenProps {
  account: Account;
  initial: ExportMode;
  supported: boolean;
  unsupportedReason?: string;
  onNext: (mode: ExportMode) => void;
  onBack: () => void;
}

const OPTIONS: ReadonlyArray<{
  key: ExportMode;
  label: string;
  description: string;
}> = [
  {
    key: "full",
    label: "Full export",
    description:
      "Create or replace the output from scratch. Existing unfinished exports can be resumed later.",
  },
  {
    key: "incremental",
    label: "Incremental append",
    description:
      "Add only new messages to a completed export with the same chat, settings and output path.",
  },
];

export function ModeScreen({
  account,
  initial,
  supported,
  unsupportedReason,
  onNext,
  onBack,
}: ModeScreenProps) {
  const initialIndex = initial === "incremental" && supported ? 1 : 0;
  const [cursor, setCursor] = useState(initialIndex);
  const safeCursor = supported ? Math.min(cursor, OPTIONS.length - 1) : 0;
  const selected = OPTIONS[safeCursor] ?? OPTIONS[0];

  useInput((_input, key) => {
    if (key.upArrow || key.downArrow) {
      if (!supported) {
        setCursor(0);
        return;
      }
      setCursor((value) =>
        key.upArrow
          ? (value - 1 + OPTIONS.length) % OPTIONS.length
          : (value + 1) % OPTIONS.length,
      );
      return;
    }
    if (key.return) {
      if (selected.key === "incremental" && !supported) return;
      onNext(selected.key);
      return;
    }
    if (key.escape) {
      onBack();
    }
  });

  return (
    <Layout account={account} hints="↑↓ move · Enter continue · Esc back">
      <Text bold color={theme.accent}>
        Export mode
      </Text>
      <Text dimColor wrap="wrap">
        Choose whether this run creates the output or extends a completed one.
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {OPTIONS.map((option, index) => {
          const current = safeCursor === index;
          const unavailable = option.key === "incremental" && !supported;
          return (
            <Box key={option.key} flexDirection="column" marginBottom={1}>
              <Text
                bold={current}
                dimColor={unavailable}
                color={current ? theme.accent : undefined}
                wrap="truncate"
              >
                {current ? "❯" : " "} {option.label}
                {unavailable ? " · unavailable" : ""}
              </Text>
              <Text dimColor={unavailable} wrap="wrap">
                {"   "}
                {option.description}
              </Text>
            </Box>
          );
        })}
      </Box>

      {supported ? (
        <Text dimColor wrap="wrap">
          Incremental append checks for a completed export when you start. Edited
          messages are skipped until edit history exists.
        </Text>
      ) : (
        <Box flexDirection="column">
          <Text color={theme.warning} wrap="wrap">
            {unsupportedReason ??
              "Incremental append is not available for the current settings."}
          </Text>
          <Text dimColor wrap="wrap">
            Go back and disable chunking or compression to use it.
          </Text>
        </Box>
      )}
    </Layout>
  );
}
