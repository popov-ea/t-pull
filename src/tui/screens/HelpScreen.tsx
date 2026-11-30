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
        <Text dimColor>s on Review saves the current settings as a profile</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Profiles</Text>
        <Text dimColor>
          Home → Profiles loads saved settings from profiles.json. The profile chat
          seeds the group search; its output and forum topic are used only when you
          pick that chat.
        </Text>
        <Text dimColor>
          Saving an existing name replaces it. telegram-export-cli reads the same
          profiles with --profile.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Presets</Text>
        <Text dimColor>
          After Group and Topic choose None, QA pairs, Decisions or Action items. None
          keeps the normal export. A preset replaces it with one JSONL dataset: a header
          with a system prompt, then one item per extraction.
        </Text>
        <Text dimColor>
          Presets force all fields and nested threading, ignore Format and Threading, skip
          Fields, Format, Threading, Chunking and Mode, and cannot be chunked, resumed or
          extended incrementally. Range, Privacy, Output and Media still apply.
          Compression is None or Zstandard.
        </Text>
        <Text dimColor>
          The screen shows the effective rules path; override cues in that JSON file.
          Profiles can select a preset and its rules file.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>What gets exported</Text>
        <Text dimColor>
          Text and captions. Without media, messages with no text are skipped.
        </Text>
        <Text dimColor>
          Service messages are skipped. Message text is always included when present.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Media</Text>
        <Text dimColor>
          None, Photos or All. All uses Photo, Video, Audio and Document toggles; the
          declared-size limit skips larger files with a warning and text still exports.
        </Text>
        <Text dimColor>
          Files go to a sibling &lt;output&gt;.media directory by default; a profile can
          set another path. It is created or checked on Continue, and only media
          metadata is written to the rows.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Threading</Text>
        <Text dimColor>
          Flat keeps the current output. Nested adds reply_to_id, reply_to_exported and
          thread_root_id to JSONL, TOON and SQLite and quotes parents in Markdown. Both
          also keeps the Replying to line in Markdown.
        </Text>
        <Text dimColor>
          Roots point to themselves. Orphan replies point to a parent outside the exported
          set; disjoint ranges may change that root. SQLite adds a threads view.
        </Text>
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
        <Text bold>Scriptable CLI</Text>
        <Text dimColor>
          For scripts and servers without a terminal, use telegram-export-cli. It shares
          the same export engine, state database and resume data.
        </Text>
        <Text dimColor>
          telegram-export-cli export --chat &lt;id|@username|title&gt; --output &lt;path&gt;
        </Text>
        <Text dimColor>
          Run telegram-export-cli --help for flags, environment variables and exit codes.
          Sign in here once before using the CLI.
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text bold>Privacy</Text>
        <Text dimColor>
          The Privacy screen redacts text (None, Basic or Strict) and sender IDs (None, Hash or
          Placeholder). Its map is created or updated with mode 0600 because it stores the original
          values. Redaction is best-effort: review the output before sharing it.
        </Text>
        <Text dimColor>
          Everything runs locally. The app talks only to Telegram and stores credentials, session
          and settings in your home directory with user-only permissions.
        </Text>
      </Box>
    </Layout>
  );
}
