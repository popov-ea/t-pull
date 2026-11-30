import { Box, Text } from "ink";
import type { ReactNode } from "react";
import type { Account } from "../../core/types.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface LayoutProps {
  account?: Account | null;
  hints: string;
  children: ReactNode;
}

/**
 * The header is deliberately a single truncating line plus a divider. A
 * bordered box depended on the account label's display width (emoji and wide
 * characters could overflow), which wrapped and broke the border on narrow
 * terminals. The username alone is enough here; the full name stays on Home.
 */
export function Layout({ account, hints, children }: LayoutProps) {
  const { columns, rows } = useTerminalSize();
  const contentWidth = Math.max(1, columns - 2);
  const username = account?.username?.trim();
  const accountLabel = account
    ? username
      ? `@${username}`
      : account.name
    : "not signed in";
  const hintLimit = Math.max(10, contentWidth);
  const hintText = hints.length > hintLimit ? `${hints.slice(0, hintLimit - 1)}…` : hints;

  return (
    <Box flexDirection="column" width={columns} height={rows} paddingX={1}>
      <Box flexShrink={0} width={contentWidth}>
        <Text wrap="truncate">
          <Text bold color={theme.accent}>
            telegram-export
          </Text>
          <Text dimColor> · {accountLabel}</Text>
        </Text>
      </Box>
      <Text dimColor>{"─".repeat(contentWidth)}</Text>
      <Box flexDirection="column" flexGrow={1} minHeight={0} marginTop={1} overflow="hidden">
        {children}
      </Box>
      <Box flexShrink={0} marginTop={1}>
        <Text dimColor>{hintText}</Text>
      </Box>
    </Box>
  );
}
