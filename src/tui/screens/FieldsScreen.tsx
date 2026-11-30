import { Box, Text } from "ink";
import { useState } from "react";
import { ALL_FIELDS, type Account, type Field } from "../../core/types.js";
import { CheckboxList } from "../components/CheckboxList.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface FieldsScreenProps {
  account: Account;
  initial: Field[];
  onNext: (fields: Field[]) => void;
  onBack: () => void;
}

export function FieldsScreen({ account, initial, onNext, onBack }: FieldsScreenProps) {
  const [selected, setSelected] = useState<Set<Field>>(() => new Set(initial));

  const toggle = (field: Field): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(field)) next.delete(field);
      else next.add(field);
      return next;
    });
  };

  return (
    <Layout
      account={account}
      hints="↑↓ move · Space toggle · a all · n none · Enter continue · Esc back"
    >
      <Text bold color={theme.accent}>
        Metadata fields
      </Text>
      <Text dimColor wrap="wrap">
        Text is always exported. JSONL and TOON omit unavailable fields; SQLite stores them as NULL.
        Transcript and Markdown show sender, date and reply target only when selected.
      </Text>

      <Box marginTop={1}>
        <CheckboxList
          selected={selected}
          onToggle={toggle}
          onAll={() => setSelected(new Set(ALL_FIELDS))}
          onNone={() => setSelected(new Set())}
          onNext={() => onNext(ALL_FIELDS.filter((field) => selected.has(field)))}
          onBack={onBack}
        />
      </Box>
    </Layout>
  );
}
