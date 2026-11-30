import { Box, Text, useInput } from "ink";
import type { ReactNode } from "react";
import { theme } from "../theme.js";

interface SearchableListProps<T> {
  items: T[];
  selected: number;
  onSelectIndex: (index: number) => void;
  onActivate: () => void;
  onBack: () => void;
  query: string;
  onQueryChange: (query: string) => void;
  renderItem: (item: T, selected: boolean) => ReactNode;
  placeholder: string;
  emptyText: string;
  active?: boolean;
  maxVisible?: number;
}

export function SearchableList<T>({
  items,
  selected,
  onSelectIndex,
  onActivate,
  onBack,
  query,
  onQueryChange,
  renderItem,
  placeholder,
  emptyText,
  active = true,
  maxVisible = 8,
}: SearchableListProps<T>) {
  useInput(
    (input, key) => {
      if (key.upArrow) {
        onSelectIndex(Math.max(0, selected - 1));
        return;
      }
      if (key.downArrow) {
        onSelectIndex(Math.min(Math.max(0, items.length - 1), selected + 1));
        return;
      }
      if (key.return) {
        if (items.length > 0) onActivate();
        return;
      }
      if (key.escape) {
        onBack();
        return;
      }
      if (key.ctrl && input === "u") {
        onQueryChange("");
        return;
      }
      if (key.backspace || key.delete) {
        onQueryChange(query.slice(0, -1));
        return;
      }
      if (key.ctrl || key.meta || key.tab) return;
      if (input) onQueryChange(query + input);
    },
    { isActive: active },
  );

  const windowSize = Math.max(1, maxVisible);
  const start = Math.max(
    0,
    Math.min(selected - Math.floor(windowSize / 2), items.length - windowSize),
  );
  const visible = items.slice(start, start + windowSize);

  return (
    <Box flexDirection="column">
      <Box>
        <Text color={theme.accent}>Search: </Text>
        {query ? (
          <Text wrap="truncate">{query}</Text>
        ) : (
          <Text dimColor wrap="truncate">
            {placeholder}
          </Text>
        )}
        <Text color={theme.accent}>▌</Text>
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {visible.length === 0 ? (
          <Text dimColor wrap="truncate">
            {emptyText}
          </Text>
        ) : (
          visible.map((item, index) => (
            <Box key={start + index}>{renderItem(item, start + index === selected)}</Box>
          ))
        )}
      </Box>
    </Box>
  );
}
