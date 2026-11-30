import { Box, Text, useInput } from "ink";
import { formatBytes, formatDateOnly, formatDuration } from "../../core/format.js";
import {
  compressionLabel,
  formatOption,
  type Account,
  type Compression,
  type ExportFormat,
  type ExportOutcome,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface ResultScreenProps {
  account: Account;
  outcome: ExportOutcome;
  format: ExportFormat;
  compression: Compression;
  onHome: () => void;
  onAgain: () => void;
  onQuit: () => void;
}

function formatHint(format: ExportFormat): string {
  switch (format) {
    case "jsonl":
      return "Each line is one JSON object.";
    case "transcript":
      return "Compact text transcript with sender and time.";
    case "markdown":
      return "Readable Markdown transcript.";
    case "toon":
      return "TOON document with a messages table.";
    case "sqlite":
      return "SQLite database with a messages_fts full-text index.";
  }
}

export function ResultScreen({
  account,
  outcome,
  format,
  compression,
  onHome,
  onAgain,
  onQuit,
}: ResultScreenProps) {
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";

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
            <Text dimColor>
              Format: {selectedFormat.label}
              {compressionText}
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              {formatHint(format)}
              {format !== "sqlite" && compression === "zstd"
                ? " Unpack with `zstd -d` before reading."
                : ""}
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
                  Delete it before exporting to the same path again. The partial file is not
                  renamed to the final output path.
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
