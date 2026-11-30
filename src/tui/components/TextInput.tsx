import { Text, useInput } from "ink";
import { useEffect, useState } from "react";
import { theme } from "../theme.js";

interface TextInputProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: (value: string) => void;
  onCancel?: () => void;
  placeholder?: string;
  mask?: boolean;
  focus?: boolean;
  width?: number;
}

export function TextInput({
  value,
  onChange,
  onSubmit,
  onCancel,
  placeholder = "",
  mask = false,
  focus = true,
  width = 48,
}: TextInputProps) {
  const [cursor, setCursor] = useState(value.length);

  useEffect(() => {
    setCursor((current) => Math.min(current, value.length));
  }, [value.length]);

  useInput(
    (input, key) => {
      if (key.return) {
        onSubmit?.(value);
        return;
      }
      if (key.escape) {
        onCancel?.();
        return;
      }
      if (key.leftArrow) {
        setCursor((current) => Math.max(0, current - 1));
        return;
      }
      if (key.rightArrow) {
        setCursor((current) => Math.min(value.length, current + 1));
        return;
      }
      if (key.home) {
        setCursor(0);
        return;
      }
      if (key.end) {
        setCursor(value.length);
        return;
      }
      if (key.ctrl && input === "u") {
        onChange("");
        setCursor(0);
        return;
      }
      if (key.backspace || key.delete) {
        if (cursor === 0) return;
        onChange(value.slice(0, cursor - 1) + value.slice(cursor));
        setCursor(cursor - 1);
        return;
      }
      if (key.ctrl || key.meta || key.tab) return;
      if (!input) return;
      onChange(value.slice(0, cursor) + input + value.slice(cursor));
      setCursor(cursor + input.length);
    },
    { isActive: focus },
  );

  const visibleWidth = Math.max(8, width);
  const display = mask ? "•".repeat(value.length) : value;

  if (!focus) {
    return value.length > 0 ? (
      <Text>{display}</Text>
    ) : (
      <Text dimColor>{placeholder}</Text>
    );
  }

  if (value.length === 0) {
    return (
      <Text>
        <Text inverse> </Text>
        <Text dimColor>{placeholder}</Text>
      </Text>
    );
  }

  const start = cursor >= visibleWidth ? cursor - visibleWidth + 1 : 0;
  const visible = display.slice(start, start + visibleWidth);
  const cursorIndex = cursor - start;
  const before = visible.slice(0, cursorIndex);
  const at = visible[cursorIndex] ?? " ";
  const after = visible.slice(cursorIndex + 1);

  return (
    <Text>
      {before}
      <Text inverse color={theme.accent}>
        {at}
      </Text>
      {after}
    </Text>
  );
}
