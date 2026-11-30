import { Box, Text, useInput } from "ink";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { theme } from "../theme.js";

interface HelpScreenProps {
  account: Account;
  onBack: () => void;
}

export function HelpScreen({ account, onBack }: HelpScreenProps) {
  useInput((_input, key) => {
    if (key.escape || key.return) onBack();
  });

  return (
    <Layout account={account} hints="Enter or Esc back">
      <Text bold color={theme.accent}>
        Help
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Navigation</Text>
        <Text dimColor>↑ ↓ move · Enter select or continue · Esc go back</Text>
        <Text dimColor>q quit from the home screen · ? open this help from the home screen</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>What gets exported</Text>
        <Text dimColor>Only text and captions. Messages with no text are skipped.</Text>
        <Text dimColor>Service messages are skipped. Media files are never downloaded.</Text>
        <Text dimColor>Message text is always included; metadata fields are optional.</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Range and output</Text>
        <Text dimColor>Dates are UTC and inclusive. A limit stops after the given count.</Text>
        <Text dimColor>
          Formats: TOON (default), JSONL, Markdown or SQLite. Zstandard compression is optional
          for text formats.
        </Text>
        <Text dimColor>
          Token chunking can split text exports under a token budget and write manifest.json;
          SQLite stays one database.
        </Text>
        <Text dimColor>
          Token profiles: exact OpenAI o200k/cl100k, approximate Claude/Gemini, or a generic
          estimate.
        </Text>
        <Text dimColor>
          On cancel or failure the file keeps the .partial suffix. Existing files are replaced only
          after confirmation.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Privacy</Text>
        <Text dimColor>
          Everything runs locally. The app talks only to Telegram and stores credentials, session
          and settings in your home directory with user-only permissions.
        </Text>
        <Text dimColor>
          Proxy: edit proxy.json in the project root (gitignored) or in
          ~/.config/telegram-export/proxy.json.
        </Text>
      </Box>
    </Layout>
  );
}
