import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { credentialsPath } from "../../core/config.js";
import type { Credentials } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { TextInput } from "../components/TextInput.js";
import { theme } from "../theme.js";

interface SetupScreenProps {
  onSave: (credentials: Credentials) => Promise<string | null>;
  onQuit: () => void;
}

export function SetupScreen({ onSave, onQuit }: SetupScreenProps) {
  const [apiId, setApiId] = useState("");
  const [apiHash, setApiHash] = useState("");
  const [row, setRow] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (): Promise<void> => {
    if (busy) return;
    if (!/^\d+$/.test(apiId.trim()) || !Number.isSafeInteger(Number(apiId)) || Number(apiId) <= 0) {
      setError("API ID must be a positive integer.");
      return;
    }
    if (!apiHash.trim()) {
      setError("API hash cannot be empty.");
      return;
    }

    setError(null);
    setBusy(true);
    const problem = await onSave({ apiId: Number(apiId.trim()), apiHash: apiHash.trim() });
    if (problem) {
      setError(problem);
      setBusy(false);
    }
  };

  useInput(
    (input, key) => {
      if (key.upArrow) {
        setRow((value) => Math.max(0, value - 1));
        return;
      }
      if (key.downArrow) {
        setRow((value) => Math.min(2, value + 1));
        return;
      }
      if (key.escape) {
        onQuit();
        return;
      }
      if (key.return && row === 2) {
        void save();
        return;
      }
      if (input === "s" && row === 2) void save();
    },
    { isActive: !busy },
  );

  return (
    <Layout hints="↑↓ field · Enter next/save · Esc quit">
      <Box flexDirection="column">
        <Text bold color={theme.accent}>
          First-time setup
        </Text>
        <Text>
          Create an application at <Text color={theme.accent}>my.telegram.org</Text> → API
          development tools, then copy its API ID and API hash.
        </Text>
        <Text dimColor>Stored in {credentialsPath} with user-only permissions.</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold={row === 0} color={row === 0 ? theme.accent : undefined}>
          {row === 0 ? "❯" : " "} API ID
        </Text>
        <Box marginLeft={2}>
          <TextInput
            value={apiId}
            onChange={setApiId}
            focus={!busy && row === 0}
            width={20}
            placeholder="12345678"
            onSubmit={() => setRow(1)}
          />
        </Box>

        <Text bold={row === 1} color={row === 1 ? theme.accent : undefined}>
          {row === 1 ? "❯" : " "} API hash
        </Text>
        <Box marginLeft={2}>
          <TextInput
            value={apiHash}
            onChange={setApiHash}
            focus={!busy && row === 1}
            width={48}
            mask
            placeholder="0123456789abcdef0123456789abcdef"
            onSubmit={() => setRow(2)}
          />
        </Box>

        <Box marginTop={1}>
          <Text bold={row === 2} color={row === 2 ? theme.accent : undefined}>
            {row === 2 ? "❯" : " "} Save and continue
          </Text>
        </Box>
      </Box>

      {busy ? (
        <Box marginTop={1}>
          <Loading label="Saving credentials..." />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
