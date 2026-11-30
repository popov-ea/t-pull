import { Box, Text, useInput } from "ink";
import { formatBytes, formatDateOnly, formatDuration } from "../../core/format.js";
import type { Account, ExportOutcome } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface ResultScreenProps {
  account: Account;
  outcome: ExportOutcome;
  onHome: () => void;
  onAgain: () => void;
  onQuit: () => void;
}

export function ResultScreen({ account, outcome, onHome, onAgain, onQuit }: ResultScreenProps) {
  useInput((input, key) => {
    if (key.escape || key.return) {
      onHome();
      return;
    }
    if (input === "e") {
      onAgain();
      return;
    }
    if (input === "q") onQuit();
  });

  return (
    <Layout account={account} hints="Enter home · e export another · q quit">
      {outcome.status === "done" ? (
        <>
          <Text bold color={theme.success}>
            Export complete
          </Text>
          <Box
            flexDirection="column"
            marginTop={1}
            borderStyle="round"
            borderColor={theme.success}
            paddingX={1}
          >
            <Text>{outcome.result.path}</Text>
            <Text dimColor>
              {outcome.result.count} messages · {formatBytes(outcome.result.bytes)} ·{" "}
              {formatDuration(outcome.result.durationMs)}
            </Text>
            <Text dimColor>
              Dates: {formatDateOnly(outcome.result.firstDate)} →{" "}
              {formatDateOnly(outcome.result.lastDate)}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              The file is ready for further processing. Each line is one JSON object.
            </Text>
          </Box>
        </>
      ) : outcome.status === "cancelled" ? (
        <>
          <Text bold color={theme.warning}>
            Export cancelled
          </Text>
          <Box
            flexDirection="column"
            marginTop={1}
            borderStyle="round"
            borderColor={theme.warning}
            paddingX={1}
          >
            <Text>{outcome.progress.written} messages were written before stopping.</Text>
            {outcome.partialPath ? (
              <>
                <Text dimColor>Partial file: {outcome.partialPath}</Text>
                <Text dimColor>
                  Delete it before exporting to the same path again. The file is not renamed to
                  .jsonl.
                </Text>
              </>
            ) : (
              <Text dimColor>Cancelled before the output file was created.</Text>
            )}
          </Box>
        </>
      ) : (
        <>
          <Text bold color={theme.danger}>
            Export failed
          </Text>
          <Box
            flexDirection="column"
            marginTop={1}
            borderStyle="round"
            borderColor={theme.danger}
            paddingX={1}
          >
            <Text>{outcome.error.message}</Text>
            {outcome.error.hint ? <Text dimColor>{outcome.error.hint}</Text> : null}
            {outcome.error.code ? <Text dimColor>Code: {outcome.error.code}</Text> : null}
            {outcome.partialPath ? (
              <Text dimColor>Partial file kept at: {outcome.partialPath}</Text>
            ) : null}
          </Box>
        </>
      )}
    </Layout>
  );
}
