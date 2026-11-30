import { Box, Text, useInput } from "ink";
import { theme } from "../theme.js";

interface ConfirmDialogProps {
  title: string;
  message: string;
  hint?: string;
  onConfirm: () => void;
  onCancel: () => void;
  active?: boolean;
}

export function ConfirmDialog({
  title,
  message,
  hint,
  onConfirm,
  onCancel,
  active = true,
}: ConfirmDialogProps) {
  useInput(
    (input, key) => {
      if (key.escape || input === "n" || input === "N") {
        onCancel();
        return;
      }
      if (key.return || input === "y" || input === "Y") {
        onConfirm();
      }
    },
    { isActive: active },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.warning}
      paddingX={1}
      paddingY={0}
    >
      <Text bold color={theme.warning}>
        {title}
      </Text>
      <Text>{message}</Text>
      {hint ? <Text dimColor>{hint}</Text> : null}
      <Text dimColor>Enter/y confirm · n/Esc cancel</Text>
    </Box>
  );
}
