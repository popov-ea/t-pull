# Task 08 — Push sync: detect and remove deleted messages from Qdrant

- Priority: P2 · Size: M–L · Depends on: none
- Status: todo

## Context

`push` is idempotent by `(chat_id, message_id, content_hash)`:

- `src/push/engine.ts` (~lines 191–216) retrieves existing point payloads for all current message
  point IDs and skips unchanged hashes; new/changed messages are embedded and upserted.
- It never lists the collection, so points for messages no longer present in the export remain
  forever. Docs state this explicitly (`docs/vector-push.md`: "**Deletions are not detected.**";
  `docs/limitations.md`: "`push` does not delete points for source messages that disappeared.").
- `src/push/qdrant.ts` client has `collectionInfo`, `createCollection`, `deleteCollection`,
  `retrievePoints`, `upsertPoints`, `pointCount`; there is no scroll/list or delete-points method.
- Exports are append-only today (incremental never deletes rows), but users re-export with date
  ranges, edit/delete on Telegram and expect a synced index. `--recreate` is the only current
  workaround.

## Goal

Let `push` optionally reconcile the collection with the current export by removing stale points
belonging to the pushed chat scope, safely and explicitly.

## Non-goals

- Do not implement edit history for exports.
- Do not remove points belonging to other chats/collections by default; deletion must be scoped.
- Do not implement Chroma/sqlite-vec targets.
- No token chunking changes.

## Required changes

1. **CLI/API surface.** Add an explicit opt-in flag to `push`, suggested:
   - `--sync` (or `--prune`): after computing current points, list existing collection points
     belonging to the same chat scope (payload `chat_id`, plus `topic_id` if the export is
     topic-scoped? decide and document; at minimum match `chat_id` and `source_format`-agnostic)
     and delete those whose `message_id` is not in the current push set. Do **not** prune by
     default. Handle `--limit`: when `--limit` caps input messages, pruning must be disabled or
     refused (otherwise a limited push deletes everything else) with a clear error or warning.
   - Consider `--prune-chat <chat_id>` alternative if `--sync` semantics get complex; keep the
     final design simple and document exact semantics.
   - Reject or clearly define interaction with `--recreate` (recreate already rebuilds; sync is a
     no-op or rejected).
   - Add flag to `PushArgs`, help text, profile validation if applicable, and MCP `start_push`
     schema (respecting task 02's restrictions; update tests).
2. **Qdrant client.** Implement `scrollPoints`/list-with-payload-pagination (Qdrant
   `POST /collections/{name}/points/scroll` with `filter`, `limit`, `offset`/`next_page_offset`,
   `with_payload: true`, `with_vector: false`) and `deletePoints` (`POST
   .../points/delete` with point ids or filter). Keep request/response handling consistent with
   existing `requestJson` style, error messages and retries. Add unit tests against the existing
   fake HTTP Qdrant server in `test/push.test.mjs` (or a helper module) for pagination and
   delete payloads.
3. **Engine.** Extend `runPushEngine`:
   - compute `deleted` count and include it in summary/progress/report phases (`compare`/
     `delete`/`upsert`); preserve existing `status` values semantics (`complete`, `unchanged`,
     `nothing-to-push`): if only deletions occur, status should reflect that work happened
     (decide: `complete` with `upserted: 0, deleted: N`, or a new status — document and test).
   - Only prune points that belong to the pushed chat scope and were present in the collection
     before this run; never delete points when input is empty unless explicitly allowed? Decide:
     if the export genuinely has zero messages, pruning everything in scope may be expected —
     guard with `--sync` and document.
   - safety: report warnings for skipped/limited input; do not prune on embedding failure before
     upserts complete (order: upsert first, then delete stale, or delete after successful upsert
     so a failure does not leave the index missing data).
4. **Tests.** Extend `test/push.test.mjs`: stale points deleted when `--sync` is set; no deletion
   without it; limited push refuses/doesn't prune; pagination across multiple scroll pages;
   wrong chat/topic scope untouched; failure path leaves stale points intact (delete after
   upsert); summary JSON fields; CLI arg parsing/help; MCP mapping test update.
5. **Docs.** Update `docs/vector-push.md` (semantics, flag, limit interaction, summary fields),
   `docs/limitations.md` and README feature/limits matrix if changed, `docs/cli.md` flag
   reference, `docs/mcp.md` if `start_push` gains the option.

## Acceptance criteria

- [ ] `push --sync` removes Qdrant points that are in the same chat scope but no longer in the
      export; default behavior without the flag is unchanged.
- [ ] `--limit` cannot cause accidental mass deletion.
- [ ] Deletion happens only after successful upsert of the current point set.
- [ ] Pagination handles collections larger than one scroll page.
- [ ] Summary/progress reports deleted count; JSON log summary includes it.
- [ ] Tests use only the fake HTTP server; `npm ci && npm test` passes.

## Verification commands

```bash
npm ci && npm test
node dist/headless.js push --help
```

## Risks / notes

- Qdrant payload filtering is server-side; ensure filter syntax matches Qdrant REST API used in
  this repo and is covered by the fake server.
- Existing test `test/golden/sqlite-*.json` and push summary tests may assert exact summary keys;
  update them deliberately and note that JSON log output gains a `deleted` field (additive).
- If collection points were created by an older t-pull without `chat_id` payload, they won't
  match the scope filter and will be left untouched; document this.
