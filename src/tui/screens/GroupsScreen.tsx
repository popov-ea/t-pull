import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import { describeError } from "../../core/errors.js";
import { truncate } from "../../core/format.js";
import type { TelegramService } from "../../core/telegram.js";
import type { Account, GroupSummary, HumanError } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { SearchableList } from "../components/SearchableList.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface GroupsScreenProps {
  service: TelegramService;
  account: Account;
  /** Seeds the search field, for example with a profile's chat. */
  initialQuery?: string;
  onSelect: (group: GroupSummary) => void;
  onBack: () => void;
  onAuthExpired: () => void;
}

export function GroupsScreen({
  service,
  account,
  initialQuery,
  onSelect,
  onBack,
  onAuthExpired,
}: GroupsScreenProps) {
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<HumanError | null>(null);
  const [query, setQuery] = useState(initialQuery ?? "");
  const [selected, setSelected] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const { columns, rows } = useTerminalSize();

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void service
      .groups()
      .then((result) => {
        if (!cancelled) setGroups(result);
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        const described = describeError(loadError);
        if (described.fatalAuth) {
          onAuthExpired();
          return;
        }
        setError(described);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [service, attempt]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return groups;
    return groups.filter((group) =>
      `${group.title} ${group.username ?? ""} ${
        group.username ? `@${group.username}` : ""
      } ${group.id}`
        .toLowerCase()
        .includes(needle),
    );
  }, [groups, query]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  useInput(
    (input) => {
      if (error && input === "r") setAttempt((value) => value + 1);
    },
    { isActive: Boolean(error) },
  );

  const current = filtered[selected];
  const maxVisible = Math.max(1, rows - 20);
  const titleWidth = Math.max(16, columns - 28);

  return (
    <Layout account={account} hints="↑↓ move · Enter select · type to search · Esc back">
      <Text bold color={theme.accent}>
        Choose a group
      </Text>
      <Text dimColor wrap="truncate">
        Search by title, username or ID. Archived groups are included.
      </Text>

      {loading ? (
        <Box marginTop={1}>
          <Loading label="Loading groups..." />
        </Box>
      ) : error ? (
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
          <Text dimColor>r retry · Esc back</Text>
        </Box>
      ) : (
        <Box marginTop={1} flexDirection="column">
          <SearchableList
            items={filtered}
            selected={selected}
            onSelectIndex={setSelected}
            onActivate={() => {
              if (current) onSelect(current);
            }}
            onBack={onBack}
            query={query}
            onQueryChange={setQuery}
            placeholder="type to filter groups"
            emptyText="No groups match this search."
            maxVisible={maxVisible}
            renderItem={(group, isSelected) => (
              <Text
                bold={isSelected}
                color={isSelected ? theme.accent : undefined}
                wrap="truncate"
              >
                {isSelected ? "❯" : " "} {truncate(group.title, titleWidth)}
                {group.username ? ` @${group.username}` : ""}
                {group.archived ? " · archived" : ""}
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
              <Text bold wrap="wrap">
                {current.title}
              </Text>
              <Text dimColor wrap="wrap">
                ID: {current.id}
              </Text>
              <Text dimColor wrap="wrap">
                {current.isForum ? "Topics enabled" : "Regular group"}
                {current.username ? ` · @${current.username}` : " · private"}
                {current.archived ? " · archived" : ""}
              </Text>
            </Box>
          ) : null}
        </Box>
      )}
    </Layout>
  );
}
