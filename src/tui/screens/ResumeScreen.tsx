import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { formatBytes } from "../../core/format.js";
import type { ResumeLookup } from "../../core/resume.js";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface ResumeScreenProps {
  account: Account;
  plan: ResumeLookup;
  busy?: boolean;
  error?: string | null;
  onResume: () => void;
  onStartOver: () => void;
  onBack: () => void;
}

type ResumeAction = "resume" | "startOver" | "back";

interface ResumeOption {
  key: ResumeAction;
  label: string;
  hint: string;
}

export function ResumeScreen({
  account,
  plan,
  busy = false,
  error,
  onResume,
  onStartOver,
  onBack,
}: ResumeScreenProps) {
  const [cursor, setCursor] = useState(0);
  const { columns } = useTerminalSize();
  const canResume = plan.status === "available";
  const formatLabel = plan.kind === "sqlite" ? "SQLite database" : "JSONL file";
  const options: ResumeOption[] = [
    ...(canResume
      ? [
          {
            key: "resume" as const,
            label: "Resume",
            hint: "Continue after the last exported message and finish the output.",
          },
        ]
      : []),
    {
      key: "startOver",
      label: "Start over",
      hint: "Abandon this export, delete the partial output and start from scratch.",
    },
    {
      key: "back",
      label: "Back",
      hint: "Return to the review screen without changing anything.",
    },
  ];
  const safeCursor = Math.min(cursor, options.length - 1);
  const selected = options[safeCursor];

  useInput(
    (input, key) => {
      if (key.upArrow) {
        setCursor((value) => (value - 1 + options.length) % options.length);
        return;
      }
      if (key.downArrow) {
        setCursor((value) => (value + 1) % options.length);
        return;
      }
      if (key.escape) {
        onBack();
        return;
      }
      if (key.return) {
        if (selected.key === "resume") onResume();
        else if (selected.key === "startOver") onStartOver();
        else onBack();
        return;
      }
      if (input === "r" && canResume) {
        onResume();
        return;
      }
      if (input === "s") {
        onStartOver();
        return;
      }
      if (input === "b") onBack();
    },
    { isActive: !busy },
  );

  const pathLimit = Math.max(12, columns - 14);
  const displayPath =
    plan.outputPath.length > pathLimit
      ? `…${plan.outputPath.slice(-(pathLimit - 1))}`
      : plan.outputPath;
  const lastMessage =
    plan.lastMessageId !== null
      ? `#${plan.lastMessageId}${plan.lastMessageDate ? ` · ${plan.lastMessageDate}` : ""}`
      : "none";

  return (
    <Layout
      account={account}
      hints={
        busy
          ? "Removing the unfinished export..."
          : "↑↓ move · Enter select · Esc back"
      }
    >
      <Text bold color={canResume ? theme.warning : theme.danger}>
        {canResume
          ? `Unfinished ${formatLabel} export found`
          : "Unfinished export cannot be resumed"}
      </Text>
      <Text dimColor wrap="truncate">
        {canResume
          ? `An earlier ${formatLabel} export stopped early. It can continue without rewriting written messages.`
          : "An earlier export is recorded as running, but it cannot be continued safely."}
      </Text>

      <Box
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={canResume ? theme.warning : theme.danger}
        paddingX={1}
      >
        <Text wrap="truncate">
          <Text dimColor>Output: </Text>
          {displayPath}
        </Text>
        <Text wrap="truncate">
          <Text dimColor>Last message: </Text>
          {lastMessage}
        </Text>
        <Text wrap="truncate">
          <Text dimColor>Already written: </Text>
          {plan.messageCount} messages · {formatBytes(plan.bytes)}
        </Text>
        {canResume ? (
          <Text dimColor wrap="truncate">
            Existing messages are kept; only new ones are appended.
          </Text>
        ) : (
          <Text color={theme.danger} wrap="wrap">
            {plan.reason}
          </Text>
        )}
        {plan.warnings.map((warning) => (
          <Text key={warning} color={theme.warning} wrap="wrap">
            {warning}
          </Text>
        ))}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {options.map((option, index) => {
          const current = index === safeCursor;
          return (
            <Text
              key={option.key}
              bold={current}
              color={current ? theme.accent : undefined}
            >
              {current ? "❯" : " "} {option.label}
            </Text>
          );
        })}
        <Text dimColor wrap="truncate">
          {selected.hint}
        </Text>
      </Box>

      {busy ? <Loading label="Removing the partial export..." /> : null}
      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
