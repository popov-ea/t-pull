import { Box, Text, useInput } from "ink";
import { formatBytes, formatDateOnly, formatDuration } from "../../core/format.js";
import {
  compressionLabel,
  formatOption,
  formatTokens,
  tokenProfileLabel,
  type Account,
  type ChunkingSettings,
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
  chunking: ChunkingSettings;
  chunked: boolean;
  onHome: () => void;
  onAgain: () => void;
  onQuit: () => void;
}

function formatHint(format: ExportFormat): string {
  switch (format) {
    case "jsonl":
      return "Each line is one JSON object.";
    case "markdown":
      return "Readable Markdown transcript.";
    case "toon":
      return "TOON document with a messages table.";
    case "sqlite":
      return "SQLite database with a messages_fts full-text index and a threads view.";
  }
}

export function ResultScreen({
  account,
  outcome,
  format,
  compression,
  chunking,
  chunked,
  onHome,
  onAgain,
  onQuit,
}: ResultScreenProps) {
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";
  const partialLabel =
    chunked || (outcome.status !== "done" && outcome.partialKind === "directory")
      ? "folder"
      : "file";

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
              {outcome.result.count} messages
              {outcome.result.tokens !== undefined
                ? ` · ${formatTokens(outcome.result.tokens)} tokens`
                : ""}
              {outcome.result.chunks !== undefined
                ? ` · ${outcome.result.chunks} chunks`
                : ""}
              {" · "}
              {formatBytes(outcome.result.bytes)} ·{" "}
              {formatDuration(outcome.result.durationMs)}
            </Text>
            <Text dimColor>
              Dates: {formatDateOnly(outcome.result.firstDate)} →{" "}
              {formatDateOnly(outcome.result.lastDate)}
            </Text>
            <Text dimColor>
              Format: {selectedFormat.label}
              {compressionText} · {tokenProfileLabel(chunking.tokenProfile)}
            </Text>
            {chunked ? (
              <Text dimColor>Manifest: {outcome.result.path}/manifest.json</Text>
            ) : null}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              {chunked
                ? `Chunked for RAG/LLM context. The manifest lists chunk ranges and token counts.${
                    compression === "zstd"
                      ? " Chunks are Zstandard-compressed; unpack with `zstd -d`."
                      : ""
                  }`
                : formatHint(format)}
              {!chunked && format !== "sqlite" && compression === "zstd"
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
                <Text dimColor>
                  Partial {partialLabel}: {outcome.partialPath}
                </Text>
                <Text dimColor>
                  Delete it before exporting to the same path again. The partial{" "}
                  {partialLabel} is not renamed to the final output path.
                </Text>
              </>
            ) : (
              <Text dimColor>
                Cancelled before the output {partialLabel} was created.
              </Text>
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
              <Text dimColor>
                Partial {partialLabel} kept at: {outcome.partialPath}
              </Text>
            ) : null}
          </Box>
        </>
      )}
    </Layout>
  );
}
