import { Text } from "ink";
import { useEffect, useState } from "react";
import { theme } from "../theme.js";

interface ProgressBarProps {
  written: number;
  total?: number;
  width: number;
}

export function ProgressBar({ written, total, width }: ProgressBarProps) {
  const size = Math.max(10, width);
  const [frame, setFrame] = useState(0);

  useEffect(() => {
    if (total !== undefined && total > 0) return;
    const timer = setInterval(() => setFrame((value) => value + 1), 120);
    return () => clearInterval(timer);
  }, [total]);

  if (total !== undefined && total > 0) {
    const ratio = Math.min(1, written / total);
    const filled = Math.round(size * ratio);
    return (
      <Text>
        <Text color={theme.accent}>{"█".repeat(filled)}</Text>
        <Text dimColor>{"░".repeat(size - filled)}</Text>
      </Text>
    );
  }

  const position = frame % size;
  const cells = Array.from({ length: size }, (_, index) => {
    const distance = Math.abs(index - position);
    return distance < 2 ? "█" : "░";
  });
  return (
    <Text>
      <Text color={theme.accent}>{cells.join("")}</Text>
    </Text>
  );
}
