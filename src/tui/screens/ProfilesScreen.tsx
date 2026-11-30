import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import { truncate } from "../../core/format.js";
import {
  ProfileError,
  loadProfilesFile,
  resolveProfile,
  resolveProfilesPath,
  type ResolvedProfile,
} from "../../core/profiles.js";
import { formatOption, type Account } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { SearchableList } from "../components/SearchableList.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface ProfilesScreenProps {
  account: Account;
  /** Test override. Defaults to resolveProfilesPath(). */
  profilesPath?: string;
  onApply: (profile: ResolvedProfile) => void;
  onBack: () => void;
}

type LoadState =
  | { status: "loading" }
  | { status: "ready"; profiles: ResolvedProfile[] }
  | { status: "error"; message: string };

function profileMode(profile: ResolvedProfile): string {
  if (profile.incremental === true) return "Incremental";
  if (profile.resume === true) return "Resume";
  return "Full";
}

function profileFormat(profile: ResolvedProfile): string {
  return profile.format ? formatOption(profile.format).label : "config default";
}

export function ProfilesScreen({
  account,
  profilesPath,
  onApply,
  onBack,
}: ProfilesScreenProps) {
  const path = useMemo(
    () => profilesPath ?? resolveProfilesPath(),
    [profilesPath],
  );
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const { columns, rows } = useTerminalSize();

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setSelected(0);

    void loadProfilesFile(path)
      .then((file) => {
        if (cancelled) return;
        const profiles = Object.keys(file.profiles)
          .sort((left, right) => left.localeCompare(right))
          .map((name) => resolveProfile(file, name));
        setState({ status: "ready", profiles });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ProfileError && error.reason === "missing") {
          setState({ status: "ready", profiles: [] });
          return;
        }
        setState({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [path, attempt]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  const retry = (): void => setAttempt((value) => value + 1);
  const ready = state.status === "ready" ? state.profiles : [];
  const empty = state.status === "ready" && ready.length === 0;

  useInput(
    (input, key) => {
      if (state.status === "error" && input === "r") {
        retry();
        return;
      }
      if (key.escape) onBack();
    },
    { isActive: state.status !== "ready" || empty },
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return ready;
    return ready.filter((profile) =>
      `${profile.name} ${profile.chat ?? ""} ${profile.output ?? ""} ${profileFormat(
        profile,
      )} ${profileMode(profile)}`
        .toLowerCase()
        .includes(needle),
    );
  }, [ready, query]);

  const current = filtered[selected];
  const maxVisible = Math.max(1, rows - 19);
  const summaryWidth = Math.max(20, columns - 4);

  return (
    <Layout
      account={account}
      hints={
        state.status === "error"
          ? "r retry · Esc back"
          : state.status === "ready" && ready.length > 0
            ? "↑↓ move · Enter apply · type to search · Esc back"
            : "Esc back"
      }
    >
      <Text bold color={theme.accent}>
        Export profiles
      </Text>
      <Text dimColor wrap="wrap">
        Saved settings shared with telegram-export-cli. Applying a profile starts a
        new export with its settings.
      </Text>

      {state.status === "loading" ? (
        <Box marginTop={1}>
          <Loading label="Loading profiles..." />
        </Box>
      ) : state.status === "error" ? (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle="round"
          borderColor={theme.danger}
          paddingX={1}
        >
          <Text bold color={theme.danger} wrap="wrap">
            {state.message}
          </Text>
          <Text dimColor>r retry · Esc back</Text>
        </Box>
      ) : empty ? (
        <Box
          flexDirection="column"
          marginTop={1}
          borderStyle="round"
          borderColor={theme.warning}
          paddingX={1}
        >
          <Text bold>No profiles found.</Text>
          <Text dimColor wrap="wrap">
            Save one from the Review screen with s, or edit {path}.
          </Text>
        </Box>
      ) : (
        <Box marginTop={1} flexDirection="column">
          <SearchableList
            items={filtered}
            selected={selected}
            onSelectIndex={setSelected}
            onActivate={() => {
              if (!current) return;
              if (
                current.preset !== undefined &&
                current.preset !== "none"
              ) {
                setNotice(
                  `Profile "${current.name}" uses the ${current.preset} preset. ` +
                    "Preset profiles are CLI-only until the TUI preset screen " +
                    "is added; run telegram-export-cli with --profile.",
                );
                return;
              }
              setNotice(null);
              onApply(current);
            }}
            onBack={onBack}
            query={query}
            onQueryChange={setQuery}
            placeholder="type to filter profiles"
            emptyText="No profiles match this search."
            maxVisible={maxVisible}
            renderItem={(profile, isSelected) => (
              <Text
                bold={isSelected}
                color={isSelected ? theme.accent : undefined}
                wrap="truncate"
              >
                {isSelected ? "❯" : " "}{" "}
                {truncate(
                  `${profile.name} · ${profile.chat ?? "chat not set"} · ${profileFormat(
                    profile,
                  )} · ${profileMode(profile)}${
                    profile.output ? ` · ${profile.output}` : ""
                  }`,
                  summaryWidth,
                )}
              </Text>
            )}
          />

          {current ? (
            <Box
              flexDirection="column"
              marginTop={1}
              borderStyle="round"
              borderColor={theme.accent}
              paddingX={1}
            >
              <Text bold wrap="truncate">
                {current.name}
              </Text>
              <Text dimColor wrap="truncate">
                Chat: {current.chat ?? "chat not set"} · Format:{" "}
                {profileFormat(current)} · Mode: {profileMode(current)}
              </Text>
              {current.output ? (
                <Text dimColor wrap="truncate">
                  Output: {current.output}
                </Text>
              ) : null}
              {current.preset !== undefined && current.preset !== "none" ? (
                <Text color={theme.warning} wrap="truncate">
                  Preset: {current.preset} (CLI-only)
                </Text>
              ) : null}
            </Box>
          ) : null}
          {notice ? (
            <Box
              flexDirection="column"
              marginTop={1}
              borderStyle="round"
              borderColor={theme.warning}
              paddingX={1}
            >
              <Text bold color={theme.warning} wrap="wrap">
                {notice}
              </Text>
            </Box>
          ) : null}
        </Box>
      )}

      <Box marginTop={1}>
        <Text dimColor wrap="wrap">
          File: {path}
        </Text>
      </Box>
    </Layout>
  );
}
