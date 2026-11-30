import { Box, Text } from "ink";
import { useRef, useState } from "react";
import { expandPath, isDirectory, pathExists } from "../../core/config.js";
import type { PresetSelection } from "../../core/presets.js";
import {
  compressionLabel,
  formatOption,
  formatTokens,
  outputExtension,
  tokenProfileLabel,
  type Account,
  type ChunkingSettings,
  type Compression,
  type ExportFormat,
} from "../../core/types.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { Layout } from "../components/Layout.js";
import { TextInput } from "../components/TextInput.js";
import { presetOutputSuffix } from "../presets.js";
import { theme } from "../theme.js";

interface OutputScreenProps {
  account: Account;
  defaultPath: string;
  initial?: string;
  format: ExportFormat;
  compression: Compression;
  chunking: ChunkingSettings;
  chunked: boolean;
  preset?: PresetSelection;
  onNext: (value: { output: string; overwrite: boolean }) => void;
  onBack: () => void;
}

export function OutputScreen({
  account,
  defaultPath,
  initial,
  format,
  compression,
  chunking,
  chunked,
  preset = "none",
  onNext,
  onBack,
}: OutputScreenProps) {
  const [path, setPath] = useState(initial ?? defaultPath);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const presetActive = preset !== "none";
  const presetSuffix = presetActive
    ? presetOutputSuffix(compression)
    : undefined;
  const selectedFormat = formatOption(format);
  const compressionText =
    format !== "sqlite" && compression !== "none"
      ? ` · ${compressionLabel(compression)}`
      : "";
  const chunkingText = chunked
    ? ` · ${formatTokens(chunking.budget)} tokens · ${tokenProfileLabel(
        chunking.tokenProfile,
      )} · manifest.json`
    : format === "sqlite"
      ? " · no chunking"
      : " · single file";

  const continueWith = async (): Promise<void> => {
    if (busy.current) return;
    const trimmed = path.trim();
    if (!trimmed) {
      setError(chunked ? "Enter an output folder path." : "Enter an output file path.");
      return;
    }
    if (presetSuffix !== undefined && !trimmed.toLowerCase().endsWith(presetSuffix)) {
      setError(`Preset outputs must end with ${presetSuffix}.`);
      return;
    }

    const resolved = expandPath(trimmed, process.cwd());
    busy.current = true;
    setChecking(true);
    setError(null);
    try {
      if (chunked) {
        if (await pathExists(resolved)) {
          if (!(await isDirectory(resolved))) {
            setError("That path is a file. Choose a folder name.");
            return;
          }
          setPending(resolved);
          return;
        }
        onNext({ output: resolved, overwrite: false });
        return;
      }

      if (await isDirectory(resolved)) {
        setError("That path is a directory. Choose a file name.");
        return;
      }
      if (await pathExists(resolved)) {
        setPending(resolved);
        return;
      }
      onNext({ output: resolved, overwrite: false });
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : String(checkError));
    } finally {
      busy.current = false;
      setChecking(false);
    }
  };

  return (
    <Layout
      account={account}
      hints={pending ? "y/Enter overwrite · n/Esc cancel" : "Enter continue · Esc back"}
    >
      <Text bold color={theme.accent}>
        {chunked ? "Output folder" : "Output file"}
      </Text>
      <Text dimColor wrap="truncate">
        Format: {selectedFormat.label}
        {compressionText}
        {chunkingText}
      </Text>
      <Text dimColor wrap="wrap">
        {presetActive
          ? `A single JSONL dataset: a header line and one extracted item per line. The path must end with ${presetSuffix}. ~ expands to your home directory.`
          : chunked
            ? "A folder with chunk files and manifest.json. ~ expands to your home directory. Missing folders are created automatically."
            : `${selectedFormat.summary}. ~ expands to your home directory. Missing folders are created automatically.`}
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>{chunked ? "Folder" : "Path"}</Text>
        <Box marginLeft={2}>
          <TextInput
            value={path}
            onChange={setPath}
            focus={pending === null}
            width={64}
            placeholder={
              chunked
                ? "~/exports/group-2026-01-15/"
                : `~/exports/group${outputExtension(format, compression)}`
            }
            onSubmit={() => {
              void continueWith();
            }}
            onCancel={onBack}
          />
        </Box>
      </Box>

      {checking ? <Text dimColor>Checking the path...</Text> : null}
      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}

      {pending !== null ? (
        <Box marginTop={1}>
          <ConfirmDialog
            title={chunked ? "Folder already exists" : "File already exists"}
            message={pending}
            hint={
              chunked
                ? "Confirming replaces the entire folder and its contents."
                : "Confirming replaces the existing file. Its current contents are lost."
            }
            onConfirm={() => {
              const target = pending;
              setPending(null);
              onNext({ output: target, overwrite: true });
            }}
            onCancel={() => setPending(null)}
          />
        </Box>
      ) : null}
    </Layout>
  );
}
