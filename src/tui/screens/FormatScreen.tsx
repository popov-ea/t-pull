import { Box, Text, useInput } from "ink";
import { useEffect, useState } from "react";
import {
  DEFAULT_FORMAT,
  FORMAT_OPTIONS,
  compressionLabel,
  type Account,
  type Compression,
  type ExportFormat,
} from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface FormatScreenProps {
  account: Account;
  initialFormat: ExportFormat;
  initialCompression: Compression;
  onNext: (format: ExportFormat, compression: Compression) => void;
  onBack: () => void;
}

const COMPRESSION_ROW = FORMAT_OPTIONS.length;
const ROW_COUNT = FORMAT_OPTIONS.length + 1;
const INITIAL_FORMAT_INDEX = Math.max(
  0,
  FORMAT_OPTIONS.findIndex((option) => option.key === DEFAULT_FORMAT),
);

export function FormatScreen({
  account,
  initialFormat,
  initialCompression,
  onNext,
  onBack,
}: FormatScreenProps) {
  const initialIndex = Math.max(
    0,
    FORMAT_OPTIONS.findIndex((option) => option.key === initialFormat),
  );
  const [formatIndex, setFormatIndex] = useState(
    initialIndex >= 0 ? initialIndex : INITIAL_FORMAT_INDEX,
  );
  const [cursor, setCursor] = useState(
    initialIndex >= 0 ? initialIndex : INITIAL_FORMAT_INDEX,
  );
  const [compression, setCompression] = useState<Compression>(initialCompression);

  useEffect(() => {
    if (cursor < FORMAT_OPTIONS.length) setFormatIndex(cursor);
  }, [cursor]);

  const selected =
    cursor < FORMAT_OPTIONS.length
      ? (FORMAT_OPTIONS[cursor] ?? FORMAT_OPTIONS[0])
      : (FORMAT_OPTIONS[formatIndex] ?? FORMAT_OPTIONS[0]);
  const compressionApplicable = selected.key !== "sqlite";
  const effectiveCompression: Compression = compressionApplicable ? compression : "none";

  const toggleCompression = (): void => {
    if (!compressionApplicable) return;
    setCompression((current) => (current === "zstd" ? "none" : "zstd"));
  };

  useInput((input, key) => {
    if (key.upArrow) {
      setCursor((value) => (value - 1 + ROW_COUNT) % ROW_COUNT);
      return;
    }
    if (key.downArrow) {
      setCursor((value) => (value + 1) % ROW_COUNT);
      return;
    }
    if (key.return) {
      onNext(selected.key, effectiveCompression);
      return;
    }
    if (key.escape) {
      onBack();
      return;
    }
    if (cursor === COMPRESSION_ROW) {
      if (input === " " || key.leftArrow || key.rightArrow) toggleCompression();
    }
  });

  return (
    <Layout account={account} hints="↑↓ move · Space compression · Enter continue · Esc back">
      <Text bold color={theme.accent}>
        Output format
      </Text>
      <Text dimColor wrap="truncate">
        Choose what the export is optimized for. You can change this for every export.
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {FORMAT_OPTIONS.map((option, index) => {
          const current = cursor === index;
          return (
            <Text
              key={option.key}
              bold={current}
              color={current ? theme.accent : undefined}
              wrap="truncate"
            >
              {current ? "❯" : " "} {option.label} · {option.bestFor}
              {option.key === DEFAULT_FORMAT ? " · default" : ""}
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
        <Text bold>
          {selected.label} <Text dimColor>· {selected.extension}</Text>
        </Text>
        <Text wrap="wrap">{selected.description}</Text>
        <Text dimColor wrap="truncate">
          Best for: {selected.bestFor} · {selected.summary}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text
          bold={cursor === COMPRESSION_ROW}
          color={cursor === COMPRESSION_ROW ? theme.accent : undefined}
          wrap="truncate"
        >
          {cursor === COMPRESSION_ROW ? "❯" : " "} Compression:{" "}
          {compressionApplicable ? compressionLabel(effectiveCompression) : "not applied to SQLite"}
        </Text>
        <Text dimColor wrap="truncate">
          {compressionApplicable
            ? "Space toggles. Zstandard makes smaller files; unpack with `zstd -d`."
            : "SQLite is already a compact binary database; compression is not applied."}
        </Text>
      </Box>
    </Layout>
  );
}
