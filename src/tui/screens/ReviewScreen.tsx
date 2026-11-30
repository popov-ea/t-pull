import { Box, Text, useInput } from "ink";
import { useState } from "react";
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
import { formatBytes } from "../../core/format.js";
import { resolveMediaDir, type MediaSettings } from "../../core/media.js";
import type { PresetSelection } from "../../core/presets.js";
import type { RedactionSettings } from "../../core/redaction.js";
import { effectiveBudget } from "../../core/tokenizer.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { TextInput } from "../components/TextInput.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import type { ExportMode } from "../mode.js";
import {
  isPresetOutputPath,
  presetLabel,
  presetOutputSuffix,
} from "../presets.js";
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
  redaction?: RedactionSettings;
  media?: MediaSettings;
  chunked: boolean;
  mode: ExportMode;
  preset?: PresetSelection;
  busy?: boolean;
  error?: string | null;
  onStart: () => void;
  onBack: () => void;
  onSaveProfile: (name: string) => Promise<{ updated: boolean }>;
  profilesPathLabel?: string;
}

function saveNameError(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "Enter a profile name.";
  if ([...name].length > 64) {
    return "Profile names must be at most 64 characters.";
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(name)) {
    return "Profile names must not contain control characters.";
  }
  return null;
}

function fieldLabels(fields: Field[]): string {
  if (fields.length === 0) return "Text only";
  const labels = FIELD_OPTIONS.filter((option) => fields.includes(option.key)).map(
    (option) => option.label,
  );
  return labels.join(", ");
}

function redactionLabel(settings: RedactionSettings): string {
  const mode =
    settings.mode === "strict"
      ? "Strict"
      : settings.mode === "basic"
        ? "Basic"
        : "Sender IDs only";
  const ids =
    settings.ids === "hash"
      ? "sender IDs hashed"
      : settings.ids === "placeholder"
        ? "sender IDs as placeholders"
        : "sender IDs unchanged";
  const parts = [`${mode} (best-effort)`, ids];
  if (settings.mapPath) parts.push(settings.mapPath);
  return parts.join(" · ");
}

function mediaLabel(media: MediaSettings, output: string): string {
  const dir = resolveMediaDir(media, output);
  const size = formatBytes(media.maxBytes);
  if (media.mode === "photos") {
    return `Photos · up to ${size} per file · ${dir}`;
  }
  return `All · ${media.types.join(", ")} · up to ${size} · ${dir}`;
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
  redaction = { mode: "none", ids: "none" },
  media,
  chunked,
  mode,
  preset = "none",
  busy = false,
  error,
  onStart,
  onBack,
  onSaveProfile,
  profilesPathLabel,
}: ReviewScreenProps) {
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const { rows } = useTerminalSize();
  // The preset review carries two extra rows; remove the breathing margins at
  // 24 rows so every fixed setting and the output path stay visible.
  const compact = rows < 30;
  const incremental = mode === "incremental";
  const presetActive = preset !== "none";
  const presetPathError =
    presetActive && !isPresetOutputPath(output, compression)
      ? `Preset outputs must end with ${presetOutputSuffix(compression)}.`
      : null;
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

  const openSave = (): void => {
    setSaveName("");
    setSaveError(null);
    setSaveOpen(true);
  };

  const closeSave = (): void => {
    if (saving) return;
    setSaveOpen(false);
    setSaveError(null);
  };

  const submitSave = (raw: string): void => {
    if (saving) return;
    const nameError = saveNameError(raw);
    if (nameError) {
      setSaveError(nameError);
      return;
    }

    const name = raw.trim();
    setSaveError(null);
    setSaving(true);
    void onSaveProfile(name)
      .then(({ updated }) => {
        setSaving(false);
        setSaveOpen(false);
        setSaveName(name);
        setSaveMessage(
          updated ? `Updated profile ${name}.` : `Saved profile ${name}.`,
        );
      })
      .catch((saveFailure: unknown) => {
        setSaving(false);
        setSaveError(
          saveFailure instanceof Error
            ? saveFailure.message
            : String(saveFailure),
        );
      });
  };

  useInput(
    (input, key) => {
      if (key.return) {
        if (presetPathError) return;
        onStart();
        return;
      }
      if (key.escape) {
        onBack();
        return;
      }
      if (input === "s" && !key.ctrl && !key.meta && !key.tab) {
        openSave();
      }
    },
    { isActive: !busy && !saveOpen && !saving },
  );

  return (
    <Layout
      account={account}
      hints={
        busy
          ? incremental
            ? "Checking the completed output..."
            : "Checking for an unfinished export..."
          : saveOpen
            ? saving
              ? "Saving profile..."
              : "Enter save · Esc cancel"
            : saveMessage
              ? `${saveMessage} · Enter start export · s save profile · Esc back`
              : "Enter start export · s save profile · Esc back"
      }
    >
      <Text bold color={theme.accent}>
        Review export
      </Text>
      <Text dimColor wrap="wrap">
        {busy
          ? incremental
            ? "Checking the completed output and the export state before starting."
            : "Checking the state database and the partial output before starting."
          : presetActive
            ? "A preset writes one JSONL dataset. Nothing is written until you start."
            : incremental
              ? "Starting appends only new messages to the completed output."
              : "Nothing has been written yet. Starting creates the output or resumes an unfinished single-file JSONL or SQLite export."}
      </Text>
      {incremental ? (
        <Text dimColor wrap="wrap">
          Requires a completed export at this path with the same chat and settings.
          Edited messages are skipped until edit history exists.
        </Text>
      ) : null}

      {saveOpen ? (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle="round"
          borderColor={theme.accent}
          paddingX={1}
        >
          <Text bold color={theme.accent}>
            Save export profile
          </Text>
          <Text dimColor wrap="wrap">
            The current settings are saved as a named profile and shared with
            telegram-export-cli.
          </Text>
          <Box marginTop={1}>
            <Text dimColor>Name: </Text>
            <TextInput
              value={saveName}
              onChange={setSaveName}
              onSubmit={submitSave}
              onCancel={closeSave}
              focus={!saving}
              width={48}
              placeholder="profile name"
            />
          </Box>
          {profilesPathLabel ? (
            <Text dimColor wrap="wrap">
              File: {profilesPathLabel}
            </Text>
          ) : null}
          {saving ? (
            <Loading label="Saving profile..." />
          ) : (
            <Text dimColor>Enter save · Esc cancel</Text>
          )}
          {saveError ? (
            <Text color={theme.danger} wrap="wrap">
              {saveError}
            </Text>
          ) : null}
        </Box>
      ) : (
        <Box
          flexDirection="column"
          marginTop={compact ? 0 : 1}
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
          {presetActive ? (
            <Box>
              <Text dimColor>Preset: </Text>
              <Text>{presetLabel(preset)}</Text>
            </Box>
          ) : null}
          {presetActive ? (
            <Box>
              <Text dimColor>Output: </Text>
              <Text>JSONL dataset (single file)</Text>
            </Box>
          ) : null}
          <Box>
            <Text dimColor>Fields: </Text>
            <Text>
              {presetActive
                ? "All fields (required by presets)"
                : fieldLabels(fields)}
            </Text>
          </Box>
          <Box>
            <Text dimColor>Range: </Text>
            <Text>{rangeLabel(range)}</Text>
          </Box>
          {redaction.mode !== "none" || redaction.ids !== "none" ? (
            <Box>
              <Text dimColor>Redaction: </Text>
              <Text>{redactionLabel(redaction)}</Text>
            </Box>
          ) : null}
          {media && media.mode !== "none" ? (
            <Box>
              <Text dimColor>Media: </Text>
              <Text>{mediaLabel(media, output)}</Text>
            </Box>
          ) : null}
          <Box>
            <Text dimColor>Format: </Text>
            <Text>
              {selectedFormat.label}
              {compressionText} · {selectedFormat.bestFor}
            </Text>
          </Box>
          <Box>
            <Text dimColor>Threading: </Text>
            <Text>
              {presetActive ? "Nested (required)" : threadingText}
            </Text>
          </Box>
          <Box flexDirection="column">
            <Box>
              <Text dimColor>Chunking: </Text>
              <Text>{presetActive ? "Off (single file)" : chunkingText}</Text>
            </Box>
          </Box>
          {presetActive ? null : (
            <Box>
              <Text dimColor>Mode: </Text>
              <Text>{incremental ? "Incremental append" : "Full export"}</Text>
            </Box>
          )}
          <Box>
            <Text dimColor>
              {presetActive ? "Path: " : chunked ? "Folder: " : "Output: "}
            </Text>
            <Text>{output}</Text>
          </Box>
          {incremental ? (
            <Box>
              <Text color={theme.warning}>
                Existing output will be extended; messages already written are kept.
              </Text>
            </Box>
          ) : overwrite ? (
            <Box>
              <Text color={theme.warning}>
                {chunked
                  ? "Existing folder and its contents will be replaced."
                  : "Existing file will be replaced."}
              </Text>
            </Box>
          ) : null}
        </Box>
      )}

      {!saveOpen ? (
        <Box marginTop={compact ? 0 : 1}>
          {busy ? (
            <Loading
              label={
                incremental
                  ? "Checking the completed output..."
                  : "Checking for an unfinished export..."
              }
            />
          ) : (
            <Text dimColor>
              {incremental
                ? "Press Enter to check the output and append new messages. You can cancel while it runs."
                : "Press Enter to begin. You can cancel while it runs."}
            </Text>
          )}
        </Box>
      ) : null}

      {presetPathError && !saveOpen ? (
        <Box marginTop={compact ? 0 : 1}>
          <Text color={theme.danger}>{presetPathError}</Text>
        </Box>
      ) : null}

      {error && !saveOpen ? (
        <Box marginTop={compact ? 0 : 1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}
    </Layout>
  );
}
