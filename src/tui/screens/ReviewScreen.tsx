import { Box, Text, useInput } from "ink";
import {
  FIELD_OPTIONS,
  compressionLabel,
  formatOption,
  type Account,
  type Compression,
  type ExportFormat,
  type ExportRange,
  type Field,
  type GroupSummary,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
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
  onStart,
  onBack,
}: ReviewScreenProps) {
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";

  useInput((_input, key) => {
    if (key.return) {
      onStart();
      return;
    }
    if (key.escape) {
      onBack();
    }
  });

  return (
    <Layout account={account} hints="Enter start export · Esc back">
      <Text bold color={theme.accent}>
        Review export
      </Text>
      <Text dimColor>Nothing has been written yet. Starting creates the output file.</Text>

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
          <Text dimColor>Output: </Text>
          <Text>{output}</Text>
        </Box>
        {overwrite ? (
          <Box>
            <Text color={theme.warning}>Existing file will be replaced.</Text>
          </Box>
        ) : null}
      </Box>

      <Box marginTop={1}>
        <Text dimColor>Press Enter to begin. You can cancel while it runs.</Text>
      </Box>
    </Layout>
  );
}
