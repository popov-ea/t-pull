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

export function Layout({ account, hints, children }: LayoutProps) {
  const { columns, rows } = useTerminalSize();
  const rawAccount = account
    ? `${account.name}${account.username ? ` (@${account.username})` : ""}`
    : "not signed in";
  const accountLimit = Math.max(10, columns - 24);
  const accountLabel =
    rawAccount.length > accountLimit ? `${rawAccount.slice(0, accountLimit - 1)}…` : rawAccount;
  const hintLimit = Math.max(10, columns - 2);
  const hintText = hints.length > hintLimit ? `${hints.slice(0, hintLimit - 1)}…` : hints;

  return (
    <Box flexDirection="column" width={columns} height={rows} paddingX={1}>
      <Box
        borderStyle="round"
        borderColor={theme.accent}
        paddingX={1}
        justifyContent="space-between"
        flexShrink={0}
      >
        <Text bold color={theme.accent}>
          telegram-export
        </Text>
        <Text dimColor>{accountLabel}</Text>
      </Box>
      <Box flexDirection="column" flexGrow={1} minHeight={0} marginTop={1} overflow="hidden">
        {children}
      </Box>
      <Box flexShrink={0} marginTop={1}>
        <Text dimColor>{hintText}</Text>
      </Box>
    </Box>
  );
}
