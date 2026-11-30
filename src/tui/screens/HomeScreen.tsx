import { Box, Text } from "ink";
import type { Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Menu } from "../components/Menu.js";
import { theme } from "../theme.js";

interface HomeScreenProps {
  account: Account;
  onExport: () => void;
  onProfiles: () => void;
  onAccount: () => void;
  onHelp: () => void;
  onQuit: () => void;
}

export function HomeScreen({
  account,
  onExport,
  onProfiles,
  onAccount,
  onHelp,
  onQuit,
}: HomeScreenProps) {
  return (
    <Layout account={account} hints="↑↓ move · Enter select · ? help · q quit">
      <Box flexDirection="column" marginBottom={1}>
        <Text bold color={theme.accent}>
          Ready to export
        </Text>
        <Text dimColor>
          {account.name}
          {account.username ? ` (@${account.username})` : ""} · id {account.id}
        </Text>
      </Box>
      <Menu
        items={[
          {
            label: "Export a group",
            hint: "Choose a group, topic, fields and output file",
            onSelect: onExport,
          },
          {
            label: "Profiles",
            hint: "Load saved export settings",
            onSelect: onProfiles,
          },
          {
            label: "Account",
            hint: "Session details and sign out",
            onSelect: onAccount,
          },
          {
            label: "Help",
            hint: "Keyboard shortcuts and export rules",
            onSelect: onHelp,
          },
          {
            label: "Quit",
            onSelect: onQuit,
          },
        ]}
        onQuit={onQuit}
        onHelp={onHelp}
      />
    </Layout>
  );
}
