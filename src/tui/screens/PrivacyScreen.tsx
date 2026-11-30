import { Box, Text, useInput } from "ink";
import { useRef, useState } from "react";
import { describeError } from "../../core/errors.js";
import {
  REDACTION_ID_MODES,
  REDACTION_MODES,
  REDACTION_WARNING,
  loadRedactor,
  type RedactionIdMode,
  type RedactionMode,
  type RedactionSettings,
} from "../../core/redaction.js";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface PrivacyScreenProps {
  account: Account;
  initial: RedactionSettings;
  /** Resolved redaction map path to display and to create or validate. */
  mapPath: string;
  onNext: (settings: RedactionSettings) => void;
  onBack: () => void;
}

type RowKey = "text" | "ids" | "continue";

const ROWS: readonly RowKey[] = ["text", "ids", "continue"];

const MODE_LABELS: Record<RedactionMode, string> = {
  none: "None",
  basic: "Basic",
  strict: "Strict",
};

const ID_LABELS: Record<RedactionIdMode, string> = {
  none: "None",
  hash: "Hash",
  placeholder: "Placeholder",
};

const MODE_DESCRIPTIONS: Record<RedactionMode, string> = {
  none: "Text and sender IDs are exported as-is.",
  basic:
    "Best-effort patterns for email, phone, IBAN, card numbers and token-bearing URLs. Sender names are not added automatically.",
  strict:
    "Basic plus display names and usernames of senders seen in the exported messages, and @mentions.",
};

const ID_DESCRIPTIONS: Record<RedactionIdMode, string> = {
  none: "sender_id is exported unchanged.",
  hash: "sender_id becomes a stable salted hash; message ids, reply ids and thread roots stay numeric.",
  placeholder: "sender_id becomes <USER_n> from the redaction map.",
};

const MODE_OPTIONS = REDACTION_MODES.map((value) => MODE_LABELS[value]).join(
  " · ",
);
const ID_OPTIONS = REDACTION_ID_MODES.map((value) => ID_LABELS[value]).join(
  " · ",
);

const CONTINUE_DESCRIPTION =
  "Continue to the output path. The map is only created or checked when redaction or sender IDs are enabled.";

function nextValue<T>(values: readonly T[], current: T): T {
  const index = values.indexOf(current);
  return values[(index + 1) % values.length] ?? values[0];
}

export function PrivacyScreen({
  account,
  initial,
  mapPath,
  onNext,
  onBack,
}: PrivacyScreenProps) {
  const [mode, setMode] = useState<RedactionMode>(initial.mode);
  const [ids, setIds] = useState<RedactionIdMode>(initial.ids);
  const [row, setRow] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { rows } = useTerminalSize();
  // The full layout has room for breathing space. On a 24-row terminal the
  // description, warning and map path must all stay visible, so use compact
  // margins and a one-line introduction.
  const compact = rows < 30;

  const rowKey = ROWS[row] ?? "text";
  const enabled = mode !== "none" || ids !== "none";

  const description =
    rowKey === "text"
      ? MODE_DESCRIPTIONS[mode]
      : rowKey === "ids"
        ? ID_DESCRIPTIONS[ids]
        : CONTINUE_DESCRIPTION;

  const cycleMode = (): void => {
    setMode((current) => nextValue(REDACTION_MODES, current));
    setError(null);
  };

  const cycleIds = (): void => {
    setIds((current) => nextValue(REDACTION_ID_MODES, current));
    setError(null);
  };

  const submit = (): void => {
    if (busyRef.current) return;

    const settings: RedactionSettings = {
      mode,
      ids,
      ...(initial.mapPath !== undefined ? { mapPath: initial.mapPath } : {}),
    };

    if (!enabled) {
      onNext(settings);
      return;
    }

    // Validate the exact path shown here. loadRedactor creates the map before
    // the export starts, so an unwritable or invalid map fails on this screen.
    // The redactor is discarded; runExport creates its own.
    busyRef.current = true;
    setBusy(true);
    setError(null);
    void loadRedactor({ ...settings, mapPath })
      .then(() => {
        busyRef.current = false;
        setBusy(false);
        onNext(settings);
      })
      .catch((failure: unknown) => {
        busyRef.current = false;
        setBusy(false);
        setError(describeError(failure).message);
      });
  };

  useInput((input, key) => {
    if (busyRef.current) return;

    if (key.upArrow) {
      setRow((value) => (value - 1 + ROWS.length) % ROWS.length);
      return;
    }
    if (key.downArrow) {
      setRow((value) => (value + 1) % ROWS.length);
      return;
    }
    if (key.escape) {
      onBack();
      return;
    }
    if (key.return) {
      if (rowKey === "text") cycleMode();
      else if (rowKey === "ids") cycleIds();
      else submit();
      return;
    }
    if (input === " " || key.leftArrow || key.rightArrow) {
      if (rowKey === "text") cycleMode();
      else if (rowKey === "ids") cycleIds();
    }
  });

  const textFocused = rowKey === "text";
  const idsFocused = rowKey === "ids";
  const continueFocused = rowKey === "continue";

  return (
    <Layout
      account={account}
      hints={
        busy
          ? "Creating or checking the redaction map..."
          : "↑↓ move · Enter change/continue · Esc back"
      }
    >
      <Text bold color={theme.accent}>
        Privacy
      </Text>
      <Text dimColor wrap={compact ? "truncate" : "wrap"}>
        {compact
          ? "Optional local redaction for text and sender IDs."
          : "Redaction is optional and applies to this export only. It can be saved in a profile."}
      </Text>

      <Box flexDirection="column" marginTop={compact ? 0 : 1}>
        <Box>
          <Text
            bold={textFocused}
            color={textFocused ? theme.accent : undefined}
          >
            {textFocused ? "❯" : " "} Text redaction: {MODE_LABELS[mode]}
          </Text>
          <Text dimColor>{` (${MODE_OPTIONS})`}</Text>
        </Box>
        <Box>
          <Text bold={idsFocused} color={idsFocused ? theme.accent : undefined}>
            {idsFocused ? "❯" : " "} Sender IDs: {ID_LABELS[ids]}
          </Text>
          <Text dimColor>{` (${ID_OPTIONS})`}</Text>
        </Box>
        <Box marginTop={compact ? 0 : 1}>
          <Text
            bold={continueFocused}
            color={continueFocused ? theme.accent : undefined}
          >
            {continueFocused ? "❯" : " "} Continue
          </Text>
        </Box>
      </Box>

      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          {description}
        </Text>
      </Box>

      {enabled ? (
        <Box marginTop={1}>
          <Text color={theme.warning} wrap="wrap">
            {REDACTION_WARNING} Review the output before sharing it.
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <Text wrap="wrap">
          <Text dimColor>Map: </Text>
          {mapPath}
        </Text>
        <Text dimColor wrap="wrap">
          The map is created or updated with mode 0600 and contains the original
          values. Keep it private.
        </Text>
      </Box>

      {busy ? (
        <Box marginTop={1}>
          <Loading label="Creating or checking the redaction map..." />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger} wrap="wrap">
            {error}
          </Text>
        </Box>
      ) : null}
    </Layout>
  );
}
