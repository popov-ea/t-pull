# Task 10 — List and export broadcast channels

- Priority: P3 · Size: M · Depends on: none
- Status: todo

## Context

TelegramService lists dialogs and filters to groups (`src/core/telegram.ts` `groups()` around
lines 110–140):

```ts
for (const dialog of [...main, ...archived]) {
  if (!dialog.isGroup || !dialog.id) continue;
  ...
}
```

`dialog.isGroup` includes megagroups/supergroups and basic groups, but excludes broadcast
channels. The README and `docs/limitations.md` say broadcast channels are not listed by the group
picker, while the comparison table says public broadcast channels are not listed yet (Telegram
Desktop limits export to messages you sent). Users who are members/admins of channels (or can
read public channels their account can access) cannot export them via TUI/CLI picker, even though
the fetch engine is read-only message history and should work for channels if the entity resolves.

Touchpoints:

- `src/core/telegram.ts` — `groups()`, dialog/entity handling (`Api.Channel`, `megagroup`,
  `broadcast`), `topics()` (channel comments/forum only), fetch loop for history.
- `src/core/types.ts` — `GroupSummary` shape; `isForum`.
- `src/core/export.ts` — chat/topic resolution and fetching assumptions about group ids.
- `src/cli/headless.ts` / `src/cli/args.ts` — `list-chats` / `--chat` selection.
- `src/tui/screens/GroupsScreen.tsx` — list display/filter.
- `src/mcp/server.ts` — `list_telegram_chats`, `list_telegram_topics`, `start_export`.
- `docs/limitations.md`, `README.md` (Limitations, comparison, matrix), `docs/cli.md`, `docs/tui.md`,
  `docs/mcp.md`, `docs/faq.md`.

## Goal

Make broadcast channels the signed-in account can read discoverable and exportable through the
existing surfaces, with honest labeling and limits.

## Non-goals

- No public-channel scraping without login (e.g., `t.me/s/` web scraping) — stay MTProto with the
  user's session.
- No bot tokens, no joining channels, no sending/editing/deleting.
- No change to message format/fields/golden outputs.
- No support for channels where history is not accessible to the account; report clearly when
  Telegram hides history.

## Required changes

1. **Discovery.** Update `TelegramService.groups()` (or add a unified chat listing) to include
   broadcast channels the account is a member of (and public channels accessible via dialogs
   the account can see), while distinguishing:
   - basic groups, supergroups/forums (existing behavior),
   - broadcast channels (`entity instanceof Api.Channel && entity.broadcast` or
     `!entity.megagroup`, verify teleproto types/fields),
   - optionally public channels resolved by username if product wants it — at minimum list what
     `getDialogs` returns, including archived, and show a type indicator.
   Keep `GroupSummary` backward compatible; add a field (e.g., `kind: "group" | "channel"`) or
   derive from existing fields without breaking profile/state settings hashes (chat id is the
   identity; `isForum` remains false for channels unless comments forum semantics apply).
2. **Fetching/export.** Verify the export fetch path works for channel entities: resolving
   `--chat` by id/title/@username, message history pagination, `minId`/offset behavior, topic
   handling (channels with linked discussion groups — do not silently export comments as if they
   were channel posts unless explicitly scoped; document), permissions/errors (CHANNEL_PRIVATE,
   CHAT_WRITE_FORBIDDEN, history hidden). Ensure `--chat @username` resolves public channels when
   the account can access them, with clear error when not.
3. **Surfaces.**
   - CLI `list-chats`: show channels clearly (type column/JSON field in `--json` output if
     present), keep existing fields stable.
   - TUI `GroupsScreen`: label channel vs group; selection proceeds normally.
   - MCP `list_telegram_chats`: include channels with type; tool description updated.
   - Profiles: no schema break; optional `kind` ignored/accepted if added to schema? Keep
     profiles minimal and update `schema/profiles.schema.json` only if needed.
4. **Tests.** Mock Telegram client tests (see `test/cli.test.mjs`, `test/tui.test.mjs`,
   `test/mcp-export.test.mjs` patterns): channel appears in listing alongside groups, sorted/labeled
   correctly; export from a channel resolves and fetches; inaccessible channel errors clearly;
   existing group/forum behavior unchanged. Add any missing mock helpers without hitting network.
5. **Docs.** Update `docs/limitations.md` (remove "broadcast channels not listed"; state what
   remains limited: history visibility, comments/threads), README comparison/limitations rows,
   `docs/faq.md`, `docs/cli.md` (`list-chats`, `--chat`), `docs/mcp.md` tool descriptions and
   `docs/tui.md` if UI labels change.

## Acceptance criteria

- [ ] Channels appear in TUI, CLI `list-chats` and MCP `list_telegram_chats` with a clear type
      distinction.
- [ ] `export --chat <channel id|title|@username>` works for accessible channels (covered by
      mocked tests); inaccessible/hidden history fails with a clear, safe error.
- [ ] Group and forum topic behavior is unchanged; all existing tests and golden outputs pass.
- [ ] Docs no longer contradict the feature.
- [ ] `npm ci && npm test` passes.

## Verification commands

```bash
npm ci && npm test
node dist/headless.js list-chats --help
```

## Risks / notes

- Telegram may return channels through `getDialogs` with `isGroup === false`; check teleproto
  dialog/entity fields in `node_modules/teleproto` (Types) rather than guessing.
- Live verification needs the maintainer's Telegram account; mocked tests are the required CI
  proof. Note manual verification steps in the PR if you could not run live.
- Do not change chat settings identity hash for existing groups; adding a non-setting `kind`
  field to the listing only affects UI/metadata. If any metadata is written to state/sidecar, keep
  schema compatible or bump with migration.
