import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import { describeError, isAuthCancel, isRetryableLoginError } from "../../core/errors.js";
import type { TelegramService } from "../../core/telegram.js";
import type { Account, HumanError } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { Loading } from "../components/Spinner.js";
import { TextInput } from "../components/TextInput.js";
import { theme } from "../theme.js";

interface LoginScreenProps {
  service: TelegramService;
  onLoggedIn: (account: Account) => void;
  onReconfigure: () => void;
  onQuit: () => void;
}

type LoginRequest =
  | { kind: "phone" }
  | { kind: "code" }
  | { kind: "password"; hint?: string };

export function LoginScreen({ service, onLoggedIn, onReconfigure, onQuit }: LoginScreenProps) {
  const [request, setRequest] = useState<LoginRequest | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<HumanError | null>(null);
  const [busy, setBusy] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<{
    resolve: (value: string) => void;
    reject: (error: Error) => void;
  } | null>(null);

  const cancelPending = (): void => {
    if (pending.current) {
      pending.current.reject(new Error("AUTH_USER_CANCEL"));
      pending.current = null;
    }
  };

  const quit = (): void => {
    cancelPending();
    onQuit();
  };

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setError(null);
    setRequest(null);
    setValue("");

    const ask = (next: LoginRequest): Promise<string> =>
      new Promise((resolve, reject) => {
        pending.current = { resolve, reject };
        setRequest(next);
        setBusy(false);
      });

    void (async () => {
      try {
        await service.login({
          phoneNumber: () => ask({ kind: "phone" }),
          phoneCode: () => ask({ kind: "code" }),
          password: (hint) => ask({ kind: "password", hint }),
          // eslint-disable-next-line @typescript-eslint/require-await -- onError may return a promise; this handler is synchronous
          onError: async (loginError) => {
            const described = describeError(loginError);
            setError(described);
            if (isRetryableLoginError(loginError)) return false;
            setBusy(false);
            return true;
          },
        });
        await service.saveSession();
        const account = await service.me();
        if (!cancelled) onLoggedIn(account);
      } catch (loginError) {
        if (cancelled || isAuthCancel(loginError)) return;
        setError(describeError(loginError));
        setBusy(false);
      }
    })();

    return () => {
      cancelled = true;
      cancelPending();
    };
  }, [service, attempt]);

  useInput(
    (input, key) => {
      if (key.escape) {
        quit();
        return;
      }
      if (key.return && !busy && error) {
        setAttempt((current) => current + 1);
        return;
      }
      if (input === "c" && !busy && error) {
        onReconfigure();
      }
    },
    { isActive: request === null },
  );

  const submit = (submitted: string): void => {
    if (!request) return;
    const value = request.kind === "password" ? submitted : submitted.trim();
    if (!value) return;
    pending.current?.resolve(value);
    pending.current = null;
    setRequest(null);
    setValue("");
    setBusy(true);
    setError(null);
  };

  const label =
    request?.kind === "phone"
      ? "Phone number (international format)"
      : request?.kind === "code"
        ? "Login code from Telegram"
        : "Two-step verification password";

  return (
    <Layout
      hints={
        request
          ? "Enter submit · Esc quit"
          : busy
            ? "Esc quit"
            : error
              ? "Enter retry · c change API credentials · Esc quit"
              : "Esc quit"
      }
    >
      <Box flexDirection="column">
        <Text bold color={theme.accent}>
          Sign in to Telegram
        </Text>
        <Text dimColor>
          Telegram may send a login code in the app or by SMS. Your password is never stored.
        </Text>
      </Box>

      {request ? (
        <Box flexDirection="column" marginTop={1}>
          <Text bold>{label}</Text>
          {request.kind === "password" && request.hint ? (
            <Text dimColor>Hint: {request.hint}</Text>
          ) : null}
          <Box marginLeft={2}>
            <TextInput
              value={value}
              onChange={setValue}
              onSubmit={submit}
              onCancel={quit}
              mask={request.kind === "password"}
              width={48}
              placeholder={request.kind === "phone" ? "+79991234567" : ""}
            />
          </Box>
        </Box>
      ) : busy ? (
        <Box marginTop={1}>
          <Loading label="Contacting Telegram..." />
        </Box>
      ) : null}

      {error ? (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle="round"
          borderColor={theme.danger}
          paddingX={1}
        >
          <Text bold color={theme.danger}>
            {error.message}
          </Text>
          {error.hint ? <Text dimColor>{error.hint}</Text> : null}
        </Box>
      ) : null}
    </Layout>
  );
}
