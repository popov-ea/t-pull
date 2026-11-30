import { Box, Text, useInput } from "ink";
import type { HumanError } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { theme } from "../theme.js";

interface BootScreenProps {
  status: string;
  error: HumanError | null;
  onRetry: () => void;
  onQuit: () => void;
}

export function BootScreen({ status, error, onRetry, onQuit }: BootScreenProps) {
  useInput(
    (input, key) => {
      if (!error) return;
      if (input === "r") onRetry();
      if (input === "q" || key.escape) onQuit();
    },
    { isActive: Boolean(error) },
  );

  return (
    <Layout hints={error ? "r retry · q quit" : "starting telegram-export"}>
      {error ? (
        <Box flexDirection="column" borderStyle="round" borderColor={theme.danger} paddingX={1}>
          <Text bold color={theme.danger}>
            Cannot start
          </Text>
          <Text>{error.message}</Text>
          {error.hint ? <Text dimColor>{error.hint}</Text> : null}
        </Box>
      ) : (
        <Loading label={status} />
      )}
    </Layout>
  );
}
