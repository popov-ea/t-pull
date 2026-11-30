import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { theme } from "../theme.js";

export interface MenuItem {
  label: string;
  hint?: string;
  onSelect: () => void;
}

interface MenuProps {
  items: MenuItem[];
  active?: boolean;
  onQuit?: () => void;
  onHelp?: () => void;
}

export function Menu({ items, active = true, onQuit, onHelp }: MenuProps) {
  const [cursor, setCursor] = useState(0);

  useInput(
    (input, key) => {
      if (key.upArrow) {
        setCursor((value) => Math.max(0, value - 1));
        return;
      }
      if (key.downArrow) {
        setCursor((value) => Math.min(items.length - 1, value + 1));
        return;
      }
      if (key.return) {
        items[cursor]?.onSelect();
        return;
      }
      if (input === "q" && onQuit) {
        onQuit();
        return;
      }
      if (input === "?" && onHelp) {
        onHelp();
      }
    },
    { isActive: active },
  );

  return (
    <Box flexDirection="column">
      {items.map((item, index) => {
        const current = index === cursor;
        return (
          <Box key={item.label} flexDirection="column" marginBottom={1}>
            <Text bold={current} color={current ? theme.accent : undefined}>
              {current ? "❯" : " "} {item.label}
            </Text>
            {item.hint ? (
              <Text dimColor>
                {"   "}
                {item.hint}
              </Text>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
}
