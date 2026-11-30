import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { isValidDateString } from "../../core/config.js";
import type { Account, ExportRange } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { TextInput } from "../components/TextInput.js";
import { theme } from "../theme.js";

interface RangeScreenProps {
  account: Account;
  initial: ExportRange;
  onNext: (range: ExportRange) => void;
  onBack: () => void;
}

const ROWS = 4;

export function RangeScreen({ account, initial, onNext, onBack }: RangeScreenProps) {
  const [since, setSince] = useState(initial.since ?? "");
  const [until, setUntil] = useState(initial.until ?? "");
  const [limit, setLimit] = useState(initial.limit !== undefined ? String(initial.limit) : "");
  const [row, setRow] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    const trimmedSince = since.trim();
    const trimmedUntil = until.trim();
    const trimmedLimit = limit.trim();

    if (trimmedSince && !isValidDateString(trimmedSince)) {
      setError("Since must be a real date in YYYY-MM-DD format.");
      setRow(0);
      return;
    }
    if (trimmedUntil && !isValidDateString(trimmedUntil)) {
      setError("Until must be a real date in YYYY-MM-DD format.");
      setRow(1);
      return;
    }
    if (trimmedSince && trimmedUntil && trimmedSince > trimmedUntil) {
      setError("Since must be earlier than or equal to Until.");
      setRow(0);
      return;
    }

    let parsedLimit: number | undefined;
    if (trimmedLimit) {
      if (!/^\d+$/.test(trimmedLimit) || Number(trimmedLimit) <= 0) {
        setError("Limit must be a positive whole number.");
        setRow(2);
        return;
      }
      parsedLimit = Number(trimmedLimit);
    }

    setError(null);
    onNext({
      since: trimmedSince || undefined,
      until: trimmedUntil || undefined,
      limit: parsedLimit,
    });
  };

  useInput((_input, key) => {
    if (key.upArrow) {
      setRow((value) => Math.max(0, value - 1));
      return;
    }
    if (key.downArrow) {
      setRow((value) => Math.min(ROWS - 1, value + 1));
      return;
    }
    if (key.return && row === ROWS - 1) {
      submit();
      return;
    }
    if (key.escape) {
      onBack();
    }
  });

  return (
    <Layout account={account} hints="↑↓ field · Enter next/continue · Esc back">
      <Text bold color={theme.accent}>
        Date range and limit
      </Text>
      <Text dimColor>
        Leave a field empty for no restriction. Dates use UTC and are inclusive.
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold={row === 0} color={row === 0 ? theme.accent : undefined}>
          {row === 0 ? "❯" : " "} Since (YYYY-MM-DD)
        </Text>
        <Box marginLeft={2}>
          <TextInput
            value={since}
            onChange={setSince}
            focus={row === 0}
            width={16}
            placeholder="no lower bound"
            onSubmit={() => setRow(1)}
          />
        </Box>

        <Box marginTop={1}>
          <Text bold={row === 1} color={row === 1 ? theme.accent : undefined}>
            {row === 1 ? "❯" : " "} Until (YYYY-MM-DD)
          </Text>
        </Box>
        <Box marginLeft={2}>
          <TextInput
            value={until}
            onChange={setUntil}
            focus={row === 1}
            width={16}
            placeholder="no upper bound"
            onSubmit={() => setRow(2)}
          />
        </Box>

        <Box marginTop={1}>
          <Text bold={row === 2} color={row === 2 ? theme.accent : undefined}>
            {row === 2 ? "❯" : " "} Maximum messages
          </Text>
        </Box>
        <Box marginLeft={2}>
          <TextInput
            value={limit}
            onChange={setLimit}
            focus={row === 2}
            width={16}
            placeholder="no limit"
            onSubmit={() => setRow(3)}
          />
        </Box>

        <Box marginTop={1}>
          <Text bold={row === 3} color={row === 3 ? theme.accent : undefined}>
            {row === 3 ? "❯" : " "} Continue
          </Text>
        </Box>
      </Box>

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
