import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { describeError } from "../../core/errors.js";
import { formatBytes } from "../../core/format.js";
import {
  DEFAULT_MEDIA_MAX_BYTES,
  MEDIA_TYPES,
  normalizeMediaTypes,
  prepareMediaDirectory,
  resolveMediaDir,
  type MediaMode,
  type MediaSettings,
  type MediaType,
} from "../../core/media.js";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface MediaScreenProps {
  account: Account;
  initial: MediaSettings;
  /** Resolved output path. The default media directory is a sibling. */
  output: string;
  onNext: (settings: MediaSettings) => void;
  onBack: () => void;
}

type Row =
  | { kind: "mode" }
  | { kind: "type"; type: MediaType }
  | { kind: "size" }
  | { kind: "continue" };

const MEDIA_MODES: readonly MediaMode[] = ["none", "photos", "all"];

const MODE_LABELS: Record<MediaMode, string> = {
  none: "None",
  photos: "Photos",
  all: "All",
};

const TYPE_LABELS: Record<MediaType, string> = {
  photo: "Photo",
  video: "Video",
  audio: "Audio",
  document: "Document",
};

const MODE_DESCRIPTIONS: Record<MediaMode, string> = {
  none: "Media stays in Telegram. Only text and captions are exported.",
  photos:
    "Download photos only. Documents, video and audio are skipped with warnings.",
  all: "Download photos, video, audio and documents selected below, subject to the size limit.",
};

const TYPE_DESCRIPTION =
  "A document is classified by its Telegram attributes and MIME type.";

const SIZE_DESCRIPTION =
  "Files whose declared size is larger are skipped with a warning; text still exports.";

const CONTINUE_DESCRIPTION = "Continue to the export mode.";

const MODE_OPTIONS = MEDIA_MODES.map((value) => MODE_LABELS[value]).join(" · ");

interface SizePreset {
  bytes: number;
  label: string;
}

const SIZE_PRESETS: readonly SizePreset[] = [
  { bytes: 10 * 1024 * 1024, label: "10 MB" },
  { bytes: DEFAULT_MEDIA_MAX_BYTES, label: "50 MB" },
  { bytes: 200 * 1024 * 1024, label: "200 MB" },
  { bytes: 1024 * 1024 * 1024, label: "1 GB" },
];

const SIZE_LABELS = new Map(SIZE_PRESETS.map((preset) => [preset.bytes, preset.label]));

function rowsFor(mode: MediaMode): Row[] {
  const rows: Row[] = [{ kind: "mode" }];
  if (mode === "all") {
    for (const type of MEDIA_TYPES) rows.push({ kind: "type", type });
  }
  if (mode !== "none") rows.push({ kind: "size" });
  rows.push({ kind: "continue" });
  return rows;
}

function nextValue<T>(values: readonly T[], current: T): T {
  const index = values.indexOf(current);
  return values[(index + 1) % values.length] ?? values[0];
}

function sizeLabel(bytes: number): string {
  return SIZE_LABELS.get(bytes) ?? formatBytes(bytes);
}

/**
 * Cycles to the next preset. A profile may store a custom limit, which is kept
 * until the user explicitly cycles; the next larger preset is used first.
 */
function nextSize(bytes: number): number {
  const exact = SIZE_PRESETS.findIndex((preset) => preset.bytes === bytes);
  if (exact >= 0) {
    return SIZE_PRESETS[(exact + 1) % SIZE_PRESETS.length]!.bytes;
  }
  const larger = SIZE_PRESETS.find((preset) => preset.bytes > bytes);
  return (larger ?? SIZE_PRESETS[0]!).bytes;
}

function descriptionFor(row: Row, mode: MediaMode): string {
  switch (row.kind) {
    case "mode":
      return MODE_DESCRIPTIONS[mode];
    case "type":
      return TYPE_DESCRIPTION;
    case "size":
      return SIZE_DESCRIPTION;
    case "continue":
      return CONTINUE_DESCRIPTION;
  }
}

export function MediaScreen({
  account,
  initial,
  output,
  onNext,
  onBack,
}: MediaScreenProps) {
  const [mode, setMode] = useState<MediaMode>(initial.mode);
  const [types, setTypes] = useState<MediaType[]>(() =>
    normalizeMediaTypes(initial.mode, initial.types),
  );
  const [maxBytes, setMaxBytes] = useState(initial.maxBytes);
  const [row, setRow] = useState(0);
  const [typeError, setTypeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { rows } = useTerminalSize();
  // At 24 rows every setting, the description, the directory and Continue must
  // stay visible, so use one line per row and no breathing margins.
  const compact = rows < 30;

  const screenRows = rowsFor(mode);
  const rowIndex = Math.min(row, screenRows.length - 1);
  const current = screenRows[rowIndex] ?? screenRows[0]!;
  const customDir = initial.dir !== undefined && initial.dir.trim() !== "";
  const settings: MediaSettings = {
    mode,
    // photos is a hard cap: report the canonical list even while the type rows
    // are hidden.
    types: normalizeMediaTypes(mode, types),
    maxBytes,
    ...(customDir ? { dir: initial.dir } : {}),
  };
  const mediaDir = resolveMediaDir(settings, output);

  const clearFeedback = (): void => {
    setTypeError(null);
    setError(null);
  };

  const cycleMode = (): void => {
    const next = nextValue(MEDIA_MODES, mode);
    setMode(next);
    setRow((value) => Math.min(value, rowsFor(next).length - 1));
    clearFeedback();
  };

  const cycleSize = (): void => {
    setMaxBytes((value) => nextSize(value));
    clearFeedback();
  };

  const toggleType = (type: MediaType): void => {
    setError(null);
    setTypeError(null);
    if (types.includes(type)) {
      if (types.length === 1) {
        setTypeError("Keep at least one media type selected.");
        return;
      }
      setTypes((currentTypes) => currentTypes.filter((value) => value !== type));
      return;
    }
    setTypes((currentTypes) =>
      MEDIA_TYPES.filter(
        (value) => value === type || currentTypes.includes(value),
      ),
    );
  };

  const submit = (): void => {
    if (busyRef.current) return;

    setTypeError(null);
    const next: MediaSettings = {
      mode,
      types: normalizeMediaTypes(mode, types),
      maxBytes,
      ...(customDir ? { dir: initial.dir } : {}),
    };

    // None never touches the filesystem, not even to create the default path.
    if (next.mode === "none") {
      onNext(next);
      return;
    }

    // Validate the exact directory shown here, before Mode and Review. A bad
    // path fails on this screen instead of after the export has started.
    busyRef.current = true;
    setBusy(true);
    setError(null);
    void prepareMediaDirectory(resolveMediaDir(next, output))
      .then(() => {
        busyRef.current = false;
        setBusy(false);
        onNext(next);
      })
      .catch((failure: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setError(
          `Could not prepare the media directory: ${describeError(failure).message}`,
        );
      });
  };

  useInput((input, key) => {
    if (busyRef.current) return;

    if (key.upArrow) {
      setRow(
        (value) =>
          (Math.min(value, screenRows.length - 1) - 1 + screenRows.length) %
          screenRows.length,
      );
      return;
    }
    if (key.downArrow) {
      setRow(
        (value) =>
          (Math.min(value, screenRows.length - 1) + 1) % screenRows.length,
      );
      return;
    }
    if (key.escape) {
      onBack();
      return;
    }
    if (key.return) {
      if (current.kind === "mode") cycleMode();
      else if (current.kind === "type") toggleType(current.type);
      else if (current.kind === "size") cycleSize();
      else submit();
      return;
    }
    if (input === " ") {
      if (current.kind === "mode") cycleMode();
      else if (current.kind === "type") toggleType(current.type);
      else if (current.kind === "size") cycleSize();
      return;
    }
    if (key.leftArrow || key.rightArrow) {
      if (current.kind === "mode") cycleMode();
      else if (current.kind === "size") cycleSize();
    }
  });

  const focused = {
    mode: current.kind === "mode",
    size: current.kind === "size",
    continue: current.kind === "continue",
  };

  return (
    <Layout
      account={account}
      hints={
        busy
          ? "Preparing the media directory..."
          : "↑↓ move · Enter/Space change or toggle · ←→ cycle · Esc back"
      }
    >
      <Text bold color={theme.accent}>
        Media
      </Text>
      <Text dimColor wrap={compact ? "truncate" : "wrap"}>
        {compact
          ? "Optional media downloads for this export."
          : "Media downloads are optional and apply to this export only. They can be saved in a profile."}
      </Text>

      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Box>
          <Text
            bold={focused.mode}
            color={focused.mode ? theme.accent : undefined}
            wrap="truncate"
          >
            {focused.mode ? "❯" : " "} Media: {MODE_LABELS[mode]}
          </Text>
          <Text dimColor>{` (${MODE_OPTIONS})`}</Text>
        </Box>

        {mode === "all"
          ? MEDIA_TYPES.map((type) => {
              const selected = types.includes(type);
              const isCurrent =
                current.kind === "type" && current.type === type;
              return (
                <Text
                  key={type}
                  bold={isCurrent}
                  color={isCurrent ? theme.accent : undefined}
                  wrap="truncate"
                >
                  {isCurrent ? "❯" : " "} [{selected ? "x" : " "}]{" "}
                  {TYPE_LABELS[type]}
                </Text>
              );
            })
          : null}

        {mode !== "none" ? (
          <Text
            bold={focused.size}
            color={focused.size ? theme.accent : undefined}
            wrap="truncate"
          >
            {focused.size ? "❯" : " "} Maximum size per file: {sizeLabel(maxBytes)}{" "}
            ({maxBytes.toLocaleString("en-US")} bytes)
          </Text>
        ) : null}

        <Box marginTop={compact ? 0 : 1}>
          <Text
            bold={focused.continue}
            color={focused.continue ? theme.accent : undefined}
          >
            {focused.continue ? "❯" : " "} Continue
          </Text>
        </Box>
      </Box>

      <Box marginTop={compact ? 0 : 1}>
        <Text dimColor wrap="wrap">
          {descriptionFor(current, mode)}
        </Text>
      </Box>

      {typeError ? (
        <Text color={theme.warning} wrap="wrap">
          {typeError}
        </Text>
      ) : null}

      <Box
        marginTop={compact ? 0 : 1}
        flexDirection="column"
      >
        <Text wrap="wrap">
          <Text dimColor>Directory: </Text>
          {mediaDir}
        </Text>
        <Text dimColor wrap="wrap">
          {customDir
            ? "Set by the loaded profile; the path is not edited here. "
            : "Default: a sibling <output>.media directory. A profile can set another path. "}
          {mode === "none"
            ? "It is not used while Media is None."
            : "It is created or checked when you continue."}
        </Text>
      </Box>

      {busy ? (
        <Box marginTop={compact ? 0 : 1}>
          <Loading label="Preparing the media directory..." />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={compact ? 0 : 1}>
          <Text color={theme.danger} wrap="wrap">
            {error}
          </Text>
        </Box>
      ) : null}
    </Layout>
  );
}
