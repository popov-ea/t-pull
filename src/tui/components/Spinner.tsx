import { Text } from "ink";
import { useEffect, useState } from "react";
import { theme } from "../theme.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function Spinner() {
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((value) => value + 1), 80);
    return () => clearInterval(timer);
  }, []);
  return <Text color={theme.accent}>{FRAMES[frame % FRAMES.length]}</Text>;
}

export function Loading({ label }: { label: string }) {
  return (
    <Text>
      <Spinner /> <Text dimColor>{label}</Text>
    </Text>
  );
}
