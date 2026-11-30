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
}

export function CheckboxList({
  selected,
  onToggle,
  onAll,
  onNone,
  onNext,
  onBack,
  active = true,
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

  return (
    <Box flexDirection="column">
      {FIELD_OPTIONS.map((option, index) => {
        const checked = selected.has(option.key);
        const current = index === cursor;
        return (
          <Box key={option.key} flexDirection="column" marginBottom={0}>
            <Text bold={current} color={current ? theme.accent : undefined}>
              {current ? "❯" : " "} [{checked ? "x" : " "}] {option.label}
            </Text>
            <Text dimColor>
              {"      "}
              {option.description}
            </Text>
          </Box>
        );
      })}
      <Box marginTop={1}>
        <Text dimColor>Text is always included. Unavailable fields are omitted.</Text>
      </Box>
    </Box>
  );
}
