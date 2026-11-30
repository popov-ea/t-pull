import { Box, Text, useInput } from "ink";
import { useState } from "react";
import { configPath, credentialsPath, sessionPath } from "../../core/config.js";
import { describeError } from "../../core/errors.js";
import { proxyDescription, type ProxyConfig } from "../../core/proxy.js";
import type { TelegramService } from "../../core/telegram.js";
import type { Account } from "../../core/types.js";
import { ConfirmDialog } from "../components/ConfirmDialog.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { theme } from "../theme.js";

interface AccountScreenProps {
  account: Account;
  service: TelegramService;
  proxy?: ProxyConfig | null;
  onBack: () => void;
  onSignedOut: () => void;
}

export function AccountScreen({
  account,
  service,
  proxy,
  onBack,
  onSignedOut,
}: AccountScreenProps) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signOut = async (): Promise<void> => {
    setConfirm(false);
    setBusy(true);
    setError(null);
    try {
      await service.logout();
      onSignedOut();
    } catch (logoutError) {
      setError(describeError(logoutError).message);
      setBusy(false);
    }
  };

  useInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (input === "s") setConfirm(true);
    },
    { isActive: !confirm && !busy },
  );

  return (
    <Layout
      account={account}
      hints={confirm ? "y/Enter sign out · n/Esc cancel" : "s sign out · Esc back"}
    >
      <Text bold color={theme.accent}>
        Account
      </Text>

      <Box
        flexDirection="column"
        marginTop={1}
        borderStyle="round"
        borderColor={theme.accent}
        paddingX={1}
      >
        <Text bold>{account.name}</Text>
        {account.username ? <Text dimColor>@{account.username}</Text> : null}
        <Text dimColor>User ID: {account.id}</Text>
        {account.phone ? <Text dimColor>Phone: {account.phone}</Text> : null}
        <Text dimColor>Proxy: {proxyDescription(proxy)}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>Session: {sessionPath}</Text>
        <Text dimColor>Credentials: {credentialsPath}</Text>
        <Text dimColor>Settings: {configPath}</Text>
      </Box>

      <Box marginTop={1}>
        <Text>
          Press <Text bold>s</Text> to sign out. The local session file is deleted, but your export
          files are not.
        </Text>
      </Box>

      {busy ? (
        <Box marginTop={1}>
          <Loading label="Signing out..." />
        </Box>
      ) : null}

      {error ? (
        <Box marginTop={1}>
          <Text color={theme.danger}>{error}</Text>
        </Box>
      ) : null}

      {confirm ? (
        <Box marginTop={1}>
          <ConfirmDialog
            title="Sign out of Telegram?"
            message="The stored session will be removed from this computer."
            hint="You can sign in again at any time."
            onConfirm={() => {
              void signOut();
            }}
            onCancel={() => setConfirm(false)}
          />
        </Box>
      ) : null}
    </Layout>
  );
}
