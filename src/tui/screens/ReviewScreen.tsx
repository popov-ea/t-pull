import { Box, Text, useInput } from "ink";
import {
  FIELD_OPTIONS,
  compressionLabel,
  formatOption,
  formatTokens,
  threadingLabel,
  tokenProfileLabel,
  type Account,
  type ChunkingSettings,
  type Compression,
  type ExportFormat,
  type ExportRange,
  type Field,
  type GroupSummary,
  type ThreadingMode,
} from "../../core/types.js";
import { effectiveBudget } from "../../core/tokenizer.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { theme } from "../theme.js";

interface ReviewScreenProps {
  account: Account;
  group: GroupSummary;
  topicId: number | null;
  topicLabel: string;
  fields: Field[];
  range: ExportRange;
  output: string;
  overwrite: boolean;
  format: ExportFormat;
  compression: Compression;
  threading: ThreadingMode;
  chunking: ChunkingSettings;
  chunked: boolean;
  busy?: boolean;
  error?: string | null;
  onStart: () => void;
  onBack: () => void;
}

function fieldLabels(fields: Field[]): string {
  if (fields.length === 0) return "Text only";
  const labels = FIELD_OPTIONS.filter((option) => fields.includes(option.key)).map(
    (option) => option.label,
  );
  return labels.join(", ");
}

function rangeLabel(range: ExportRange): string {
  const parts: string[] = [];
  if (range.since) parts.push(`from ${range.since}`);
  if (range.until) parts.push(`until ${range.until}`);
  if (range.limit !== undefined) parts.push(`at most ${range.limit} messages`);
  return parts.length > 0 ? parts.join(", ") : "All messages";
}

export function ReviewScreen({
  account,
  group,
  topicId,
  topicLabel,
  fields,
  range,
  output,
  overwrite,
  format,
  compression,
  threading,
  chunking,
  chunked,
  busy = false,
  error,
  onStart,
  onBack,
}: ReviewScreenProps) {
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";
  const threadingText =
    threading === "flat"
      ? "Flat · reply_to_id only when selected"
      : `${threadingLabel(threading)} · ${
          format === "markdown"
            ? threading === "both"
              ? "reply line and parent quotes"
              : "parent quotes"
            : format === "sqlite"
              ? "thread columns and threads view"
              : "automatic thread fields"
        }`;
  const chunkingText = chunked
    ? `${formatTokens(chunking.budget)} tokens · ${tokenProfileLabel(
        chunking.tokenProfile,
      )} · effective ${formatTokens(
        effectiveBudget(chunking.budget, chunking.safetyMargin),
      )} · overlap ${chunking.overlapMessages} · manifest.json`
    : format === "sqlite"
      ? `not applied to SQLite · estimate with ${tokenProfileLabel(
          chunking.tokenProfile,
        )} in export_meta`
      : `Off (single file) · estimate with ${tokenProfileLabel(chunking.tokenProfile)}`;

  useInput(
    (_input, key) => {
      if (key.return) {
        onStart();
        return;
      }
      if (key.escape) {
        onBack();
      }
    },
    { isActive: !busy },
  );

  return (
    <Layout
      account={account}
      hints={busy ? "Checking for an unfinished export..." : "Enter start export · Esc back"}
    >
      <Text bold color={theme.accent}>
        Review export
      </Text>
      <Text dimColor>
        {busy
          ? "Checking the state database and the partial output before starting."
          : "Nothing has been written yet. Starting creates the output or resumes an unfinished single-file JSONL or SQLite export."}
      </Text>

      <Box
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={theme.accent}
        paddingX={1}
      >
        <Box>
          <Text dimColor>Group: </Text>
          <Text bold>{group.title}</Text>
        </Box>
        <Box>
          <Text dimColor>Scope: </Text>
          <Text>{topicId === null ? "Entire group" : `${topicLabel} (#${topicId})`}</Text>
        </Box>
        <Box>
          <Text dimColor>Fields: </Text>
          <Text>{fieldLabels(fields)}</Text>
        </Box>
        <Box>
          <Text dimColor>Range: </Text>
          <Text>{rangeLabel(range)}</Text>
        </Box>
        <Box>
          <Text dimColor>Format: </Text>
          <Text>
            {selectedFormat.label}
            {compressionText} · {selectedFormat.bestFor}
          </Text>
        </Box>
        <Box>
          <Text dimColor>Threading: </Text>
          <Text>{threadingText}</Text>
        </Box>
        <Box flexDirection="column">
          <Box>
            <Text dimColor>Chunking: </Text>
            <Text>{chunkingText}</Text>
          </Box>
        </Box>
        <Box>
          <Text dimColor>{chunked ? "Folder: " : "Output: "}</Text>
          <Text>{output}</Text>
        </Box>
        {overwrite ? (
          <Box>
            <Text color={theme.warning}>
              {chunked
                ? "Existing folder and its contents will be replaced."
                : "Existing file will be replaced."}
            </Text>
          </Box>
        ) : null}
      </Box>

      <Box marginTop={1}>
        {busy ? (
          <Loading label="Checking for an unfinished export..." />
        ) : (
          <Text dimColor>Press Enter to begin. You can cancel while it runs.</Text>
        )}
      </Box>

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
