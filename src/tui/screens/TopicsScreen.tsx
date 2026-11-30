import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useRef, useState } from "react";
import { describeError } from "../../core/errors.js";
import { truncate } from "../../core/format.js";
import type { TelegramService } from "../../core/telegram.js";
import type { Account, GroupSummary, HumanError, TopicSummary } from "../../core/types.js";
import { Layout } from "../components/Layout.js";
import { SearchableList } from "../components/SearchableList.js";
import { Loading } from "../components/Spinner.js";
import { useTerminalSize } from "../hooks/useTerminalSize.js";
import { theme } from "../theme.js";

interface TopicsScreenProps {
  service: TelegramService;
  account: Account;
  group: GroupSummary;
  /** Topic preselected by a loaded profile; the user still confirms it. */
  initialTopicId?: number;
  onSelect: (topic: TopicSummary | null) => void;
  onBack: () => void;
  onAuthExpired: () => void;
}

const ENTIRE_GROUP: TopicSummary = {
  id: -1,
  title: "Entire group",
  pinned: false,
  closed: false,
};

export function TopicsScreen({
  service,
  account,
  group,
  initialTopicId,
  onSelect,
  onBack,
  onAuthExpired,
}: TopicsScreenProps) {
  const [topics, setTopics] = useState<TopicSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<HumanError | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const appliedInitial = useRef(false);
  const { columns, rows } = useTerminalSize();

  useEffect(() => {
    if (!group.isForum) {
      onSelect(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void service
      .topics(group)
      .then((result) => {
        if (!cancelled) setTopics(result);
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
  }, [service, group, attempt]);

  const items = useMemo(() => {
    const all = [ENTIRE_GROUP, ...topics];
    const needle = query.trim().toLowerCase();
    if (!needle) return all;
    return all.filter((topic) => topic.title.toLowerCase().includes(needle));
  }, [topics, query]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  // Preselect the topic named by a loaded profile once the list is ready.
  // The user still confirms with Enter, and changing the search keeps control.
  useEffect(() => {
    if (appliedInitial.current || loading) return;
    appliedInitial.current = true;
    if (initialTopicId === undefined) return;
    const index = items.findIndex((topic) => topic.id === initialTopicId);
    if (index >= 0) setSelected(index);
  }, [items, initialTopicId, loading]);

  useInput(
    (input) => {
      if (error && input === "r") setAttempt((value) => value + 1);
    },
    { isActive: Boolean(error) },
  );

  const current = items[selected];
  const maxVisible = Math.max(1, rows - 19);
  const titleWidth = Math.max(16, columns - 26);

  return (
    <Layout account={account} hints="↑↓ move · Enter select · type to search · Esc back">
      <Text bold color={theme.accent} wrap="truncate">
        {group.title}
      </Text>
      <Text dimColor wrap="truncate">
        Choose a topic, or export the entire accessible group history.
      </Text>

      {loading ? (
        <Box marginTop={1}>
          <Loading label="Loading topics..." />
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
            items={items}
            selected={selected}
            onSelectIndex={setSelected}
            onActivate={() => {
              if (!current) return;
              onSelect(current.id === -1 ? null : current);
            }}
            onBack={onBack}
            query={query}
            onQueryChange={setQuery}
            placeholder="type to filter topics"
            emptyText="No topics match this search."
            maxVisible={maxVisible}
            renderItem={(topic, isSelected) => (
              <Text
                bold={isSelected}
                color={isSelected ? theme.accent : undefined}
                wrap="truncate"
              >
                {isSelected ? "❯" : " "} {truncate(topic.title, titleWidth)}
                {topic.id === -1 ? "" : `  #${topic.id}`}
                {topic.pinned ? " · pinned" : ""}
                {topic.closed ? " · closed" : ""}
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
                {current.id === -1
                  ? "All accessible messages in the group"
                  : `Topic ID ${current.id}${current.closed ? " · closed" : ""}`}
              </Text>
            </Box>
          ) : null}
        </Box>
      )}
    </Layout>
  );
}
