import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { FIELD_OPTIONS, type Field } from "../../core/types.js";
import { theme } from "../theme.js";

interface CheckboxListProps {
  selected: Set<Field>;
  onToggle: (field: Field) => void;
  onAll: () => void;
  onNone: () => void;
  onNext: () => void;
  onBack: () => void;
  active?: boolean;
  /**
   * One line per field plus the current field's description. Used on short
   * terminals so the cursor and the Continue action never scroll out of view.
   */
  compact?: boolean;
}

export function CheckboxList({
  selected,
  onToggle,
  onAll,
  onNone,
  onNext,
  onBack,
  active = true,
  compact = false,
}: CheckboxListProps) {
  const [cursor, setCursor] = useState(0);

  useInput(
    (input, key) => {
      if (key.upArrow) {
        setCursor((value) => Math.max(0, value - 1));
        return;
      }
      if (key.downArrow) {
        setCursor((value) => Math.min(FIELD_OPTIONS.length - 1, value + 1));
        return;
      }
      if (key.return) {
        onNext();
        return;
      }
      if (key.escape) {
        onBack();
        return;
      }
      if (input === " ") {
        const option = FIELD_OPTIONS[cursor];
        if (option) onToggle(option.key);
        return;
      }
      if (input === "a") {
        onAll();
        return;
      }
      if (input === "n") {
        onNone();
      }
    },
    { isActive: active },
  );

  const current = FIELD_OPTIONS[cursor];

  return (
    <Box flexDirection="column">
      {FIELD_OPTIONS.map((option, index) => {
        const checked = selected.has(option.key);
        const isCurrent = index === cursor;
        if (compact) {
          return (
            <Text
              key={option.key}
              bold={isCurrent}
              color={isCurrent ? theme.accent : undefined}
              wrap="truncate"
            >
              {isCurrent ? "❯" : " "} [{checked ? "x" : " "}] {option.label}
            </Text>
          );
        }
        return (
          <Box key={option.key} flexDirection="column" marginBottom={0}>
            <Text bold={isCurrent} color={isCurrent ? theme.accent : undefined}>
              {isCurrent ? "❯" : " "} [{checked ? "x" : " "}] {option.label}
            </Text>
            <Text dimColor>
              {"      "}
              {option.description}
            </Text>
          </Box>
        );
      })}
      {compact ? (
        <Box flexDirection="column" marginTop={1}>
          <Text dimColor wrap={current ? "wrap" : "truncate"}>
            {current?.description ?? ""}
          </Text>
          <Text dimColor wrap="truncate">
            Text is always included. Space toggles · a all · n none.
          </Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text dimColor>Text is always included. Unavailable fields are omitted.</Text>
        </Box>
      )}
    </Box>
  );
}
