import { Box, Text, useInput } from "ink";
import { useState } from "react";
import {
  THREADING_OPTIONS,
  type Account,
  type ThreadingMode,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface ThreadingScreenProps {
  account: Account;
  initial: ThreadingMode;
  onNext: (threading: ThreadingMode) => void;
  onBack: () => void;
}

export function ThreadingScreen({
  account,
  initial,
  onNext,
  onBack,
}: ThreadingScreenProps) {
  const initialIndex = Math.max(
    0,
    THREADING_OPTIONS.findIndex((option) => option.key === initial),
  );
  const [cursor, setCursor] = useState(initialIndex);

  const selected = THREADING_OPTIONS[cursor] ?? THREADING_OPTIONS[0];

  useInput((_input, key) => {
    if (key.upArrow) {
      setCursor(
        (value) =>
          (value - 1 + THREADING_OPTIONS.length) % THREADING_OPTIONS.length,
      );
      return;
    }
    if (key.downArrow) {
      setCursor((value) => (value + 1) % THREADING_OPTIONS.length);
      return;
    }
    if (key.return) {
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
        Conversation threading
      </Text>
      <Text dimColor wrap="wrap">
        Thread metadata is reconstructed from the exported messages themselves. It is
        applied to JSONL, TOON and SQLite; Markdown uses quoted parents and, in Both,
        the reply line as well.
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {THREADING_OPTIONS.map((option, index) => {
          const current = cursor === index;
          return (
            <Text
              key={option.key}
              bold={current}
              color={current ? theme.accent : undefined}
              wrap="truncate"
            >
              {current ? "❯" : " "} {option.label} · {option.summary}
            </Text>
          );
        })}
      </Box>

      <Box
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={theme.accent}
        paddingX={1}
      >
        <Text bold>{selected.label}</Text>
        <Text wrap="wrap">{selected.description}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text dimColor wrap="wrap">
          Thread fields are reply_to_id (number or null), reply_to_exported (true, false
          or null) and thread_root_id. A root points to itself; an orphan points to a
          parent that was not exported.
        </Text>
        <Text dimColor wrap="wrap">
          Roots are deterministic for one exported set. Exports of disjoint ranges may
          change the orphan root if a missing parent is later included.
        </Text>
      </Box>
    </Layout>
  );
}
