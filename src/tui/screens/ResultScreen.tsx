import { Box, Text, useInput } from "ink";
import { formatBytes, formatDateOnly, formatDuration } from "../../core/format.js";
import type { PresetSelection } from "../../core/presets.js";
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
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import type { ExportMode } from "../mode.js";
import { presetLabel } from "../presets.js";
import { theme } from "../theme.js";

interface ResultScreenProps {
  account: Account;
  outcome: ExportOutcome;
  format: ExportFormat;
  compression: Compression;
  chunking: ChunkingSettings;
  chunked: boolean;
  mode: ExportMode;
  preset?: PresetSelection;
  /** Effective media directory when media was enabled for the run. */
  mediaDir?: string;
  onHome: () => void;
  onAgain: () => void;
  onQuit: () => void;
}

const MAX_WARNINGS = 3;

function warningLabel(warning: string, limit: number): string {
  return warning.length > limit ? `${warning.slice(0, limit - 1)}…` : warning;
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
    case "plugin":
      return "Custom formatter plugin output.";
  }
}

export function ResultScreen({
  account,
  outcome,
  format,
  compression,
  chunking,
  chunked,
  mode,
  preset = "none",
  mediaDir,
  onHome,
  onAgain,
  onQuit,
}: ResultScreenProps) {
  const { columns } = useTerminalSize();
  const presetActive = preset !== "none";
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";
  const partialLabel =
    chunked || (outcome.status !== "done" && outcome.partialKind === "directory")
      ? "folder"
      : "file";
  const incremental =
    outcome.status === "done" && outcome.result.mode === "incremental";
  const added = outcome.status === "done" ? outcome.result.added : undefined;
  const nothingNew = incremental && added === 0;
  const skippedEdits =
    outcome.status === "done" ? outcome.result.skippedEdits : undefined;
  const warnings =
    outcome.status === "done" ? (outcome.result.warnings ?? []) : [];
  const warningLimit = Math.max(24, columns - 4);
  const shownWarnings = warnings
    .slice(0, MAX_WARNINGS)
    .map((warning) => warningLabel(warning, warningLimit));
  const hiddenWarnings = warnings.length - shownWarnings.length;
  // Incremental JSONL and SQLite append to the final file. TOON and Markdown
  // still stage a .partial file, so the existing partial wording stays.
  const incrementalOutput =
    mode === "incremental" &&
    !chunked &&
    (format === "jsonl" || format === "sqlite");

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
            {incremental
              ? "Incremental export complete"
              : presetActive
                ? "Preset dataset"
                : "Export complete"}
          </Text>
          {presetActive ? (
            <Text dimColor>Preset: {presetLabel(preset)}</Text>
          ) : null}
          {nothingNew ? (
            <Box marginTop={1}>
              <Text bold color={theme.success}>
                Nothing new; the output was unchanged.
              </Text>
            </Box>
          ) : null}
          <Box
            flexDirection="column"
            marginTop={1}
            borderStyle="round"
            borderColor={theme.success}
            paddingX={1}
          >
            <Text>{outcome.result.path}</Text>
            <Text dimColor>
              {outcome.result.count}{" "}
              {presetActive ? "source messages" : "messages"}
              {incremental && added !== undefined && added > 0
                ? ` · ${added} new ${added === 1 ? "message" : "messages"}`
                : ""}
              {outcome.result.tokens !== undefined
                ? ` · ${formatTokens(outcome.result.tokens)} tokens`
                : ""}
              {outcome.result.chunks !== undefined
                ? ` · ${outcome.result.chunks} chunks`
                : ""}
              {" · "}
              {formatBytes(outcome.result.bytes)} ·{" "}
              {formatDuration(outcome.result.durationMs)}
              {outcome.result.mediaFiles !== undefined
                ? ` · ${outcome.result.mediaFiles} media files · ${formatBytes(
                    outcome.result.mediaBytes ?? 0,
                  )}`
                : ""}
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
            {outcome.result.mediaFiles !== undefined && mediaDir ? (
              <Text dimColor>Media files are kept in {mediaDir}.</Text>
            ) : null}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              {presetActive
                ? "The first line is the dataset header with the system prompt; each following line is one extracted item. The dataset item count is not tracked here."
                : chunked
                  ? `Chunked for RAG/LLM context. The manifest lists chunk ranges and token counts.${
                      compression === "zstd"
                        ? " Chunks are Zstandard-compressed; unpack with `zstd -d`."
                        : ""
                    }`
                  : formatHint(format)}
              {!presetActive &&
              !chunked &&
              format !== "sqlite" &&
              compression === "zstd"
                ? " Unpack with `zstd -d` before reading."
                : ""}
            </Text>
          </Box>
          {skippedEdits !== undefined && skippedEdits > 0 ? (
            <Box marginTop={1}>
              <Text color={theme.warning} wrap="wrap">
                Skipped {skippedEdits} edited{" "}
                {skippedEdits === 1 ? "message" : "messages"}. Edit history is not
                exported yet.
              </Text>
            </Box>
          ) : null}
          {shownWarnings.length > 0 ? (
            <Box flexDirection="column" marginTop={1}>
              {shownWarnings.map((warning, index) => (
                <Text key={`${index}-${warning}`} color={theme.warning} wrap="wrap">
                  {warning}
                </Text>
              ))}
              {hiddenWarnings > 0 ? (
                <Text dimColor>
                  …and {hiddenWarnings} more{" "}
                  {hiddenWarnings === 1 ? "warning" : "warnings"}.
                </Text>
              ) : null}
            </Box>
          ) : null}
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
            <Text>
              {incrementalOutput
                ? `${outcome.progress.written} messages are in the output.`
                : `${outcome.progress.written} messages were written before stopping.`}
            </Text>
            {outcome.partialPath ? (
              <>
                <Text dimColor>
                  {incrementalOutput ? "Output: " : `Partial ${partialLabel}: `}
                  {outcome.partialPath}
                </Text>
                <Text dimColor>
                  {incrementalOutput
                    ? "Messages added before cancelling are kept. Run incremental append again to continue, or a full export to replace the file."
                    : `Delete it before exporting to the same path again. The partial ${partialLabel} is not renamed to the final output path.`}
                </Text>
              </>
            ) : (
              <Text dimColor>
                Cancelled before the output {partialLabel} was created.
              </Text>
            )}
            {mediaDir ? (
              <Text dimColor>
                Completed media files are kept in {mediaDir}.
              </Text>
            ) : null}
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
                {incrementalOutput ? "Output: " : `Partial ${partialLabel} kept at: `}
                {outcome.partialPath}
              </Text>
            ) : null}
            {incrementalOutput ? (
              <Text dimColor>
                The output may contain messages added before the failure.
              </Text>
            ) : null}
            {mediaDir ? (
              <Text dimColor>
                Completed media files are kept in {mediaDir}.
              </Text>
            ) : null}
          </Box>
        </>
      )}
    </Layout>
  );
}
