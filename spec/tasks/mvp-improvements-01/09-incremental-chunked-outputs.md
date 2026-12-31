# Task 09 — Incremental exports for chunked outputs

- Priority: P3 · Size: L · Depends on: none
- Status: todo

## Context

`--incremental` appends new messages to a completed single-file export. Current constraints
(`src/core/incremental.ts` ~lines 24–35, ~947; `src/core/resume.ts` ~lines 18–45):

- supported for single-file JSONL/TOON/Markdown/SQLite, uncompressed, non-chunked;
- rejected for chunked outputs (`--max-tokens` / chunk folder with `manifest.json`), compressed
  outputs, presets and formatter plugins;
- `--incremental` cannot be combined with `--overwrite`, `--resume`, `--restart`;
- docs: `docs/incremental-resume.md`.

Chunked output is the main LLM workflow (`--max-tokens`, `--tokenizer`, chunk folder + manifest
with `export_id`, `message_count`, overlap and token accounting). Users who initially export a
large chat chunked cannot incrementally extend it without re-exporting everything.

Relevant code: `src/core/chunk-writer.ts`, `src/core/chunking.ts`, `src/core/formatters.ts`
(manifest writing), `src/core/incremental.ts`, `src/core/state.ts` (checkpoints), `docs/chunking.md`,
`docs/incremental-resume.md`, tests `test/incremental.test.mjs`, `test/chunking.test.mjs`,
`test/golden/toon-flat-chunked/*`.

## Goal

Allow `--incremental` to extend an existing completed chunked (uncompressed) export with new
messages while keeping manifest consistency, deterministic chunking and duplicate safety.

## Non-goals

- Do not support compressed chunked incremental (`.zst` chunks) unless trivial; explicitly keep
  rejecting compressed outputs with an accurate message.
- Do not add resume for chunked exports in this task (separate; `--resume` can stay single-file).
- Do not change chunk output bytes for non-incremental runs (golden fixtures must stay identical).
- Presets/plugins remain unsupported for incremental.

## Required changes

1. **Define semantics and document them before coding** (in the PR and docs):
   - The existing chunk folder is the base; new messages are appended after the last exported
     message, using the same chunker settings (tokenizer, budget, safety margin, overlap,
     threading, fields, format, compression `none`).
   - Decide how new messages flow into chunks: append to the last chunk while it fits the budget,
     otherwise open new chunk(s) numbered after the highest existing chunk. Define behavior for
     `--chunk-overlap` (overlap should not duplicate already exported messages; reconcile with
     overlap semantics and document).
   - Manifest updates: `export_id`? `message_count`, `total_tokens`/chunk stats, date range,
     `updated_at`/`last_run_id`-style metadata if consistent with TOON incremental conventions,
     `status: complete`. Preserve `exported_at` and original chunk files that did not change.
   - Edits to already exported messages: continue skipping with a warning (same as single-file).
2. **Implementation.**
   - Relax `canIncrement`/validation in `src/core/incremental.ts` for chunked outputs with
     compression `none` (JSONL/TOON/Markdown chunk folders; keep SQLite out — SQLite is never
     chunked).
   - Read manifest + last chunk(s) to determine the append point and existing message IDs. Reuse
     chunk writer code rather than duplicating token counting/threading. Be careful with
     threading across the old/new boundary (`--threading nested|both` reply parents that live in
     earlier chunks) — reuse the existing thread resolver approach; state in docs if cross-run
     thread reconstruction has limits (similar to Markdown parent-quote limitation).
   - Atomicity: stage changes (e.g., write new chunks and a new manifest to a temp/partial
     location or keep `.partial`/backup of overwritten last chunk + manifest) and commit with
     rename only after success so a crash does not corrupt a completed chunk folder. Define crash
     recovery/restore behavior and test it.
   - State DB/checkpoint compatibility: incremental settings identity must include chunking
     options (max tokens/tokenizer/overlap/margin) so changing them is rejected with a clear
     message, like other format/fields mismatches. Update state schema only if needed (current
     `STATE_SCHEMA_VERSION = 6`; bump + migration if a new column is required).
   - CLI/TUI/profile validation messages updated. `--incremental` + `--resume`/`--restart`/
     `--overwrite` still rejected.
3. **Tests.** New cases in `test/incremental.test.mjs` using a mock Telegram client:
   - append within last chunk and overflow to new chunks (compare with a full export of the same
     dataset: message set equal, chunk counts/word splitting deterministic per defined semantics);
   - no-op incremental leaves every file byte-identical and reports `Nothing new`;
   - settings mismatch (tokenizer/budget/overlap changed) exits with clear error;
   - duplicate prevention across runs (overlap enabled);
   - threading replies across old/new boundary behave as documented;
   - simulated failure mid-incremental leaves completed folder valid; retry succeeds;
   - compressed chunked still rejected; preset/plugin still rejected;
   - existing golden tests unchanged.
4. **Docs.** Update `docs/incremental-resume.md` (chunked incremental section: support matrix,
   limitations), `docs/chunking.md` if needed, `docs/limitations.md`, README feature matrix and
   limitations bullet, `docs/cli.md` flag text. Mention what remains unsupported (chunked resume,
   compressed incremental).

## Acceptance criteria

- [ ] A completed uncompressed chunked JSONL/TOON/Markdown export can be incrementally extended
      with new messages; manifest and chunk files stay consistent.
- [ ] No duplicate messages and no corruption of completed outputs on simulated failure.
- [ ] Chunking settings are part of incremental identity and mismatch is rejected clearly.
- [ ] Existing non-incremental chunked output is byte-identical (golden tests unchanged).
- [ ] TUI/MCP/CLI validations and docs updated consistently.
- [ ] `npm ci && npm test` passes with new tests.

## Verification commands

```bash
npm ci && npm test
```

## Risks / notes

- This is the most complex task in the pack; if during design the atomic update or cross-chunk
  threading semantics look too invasive, split across two PRs (parser/manifest foundation, then
  incremental) and report the split in the PR.
- Do not modify `test/golden/**` fixtures; add new fixtures only for new incremental scenarios
  and keep them deterministic under the test fixture's timestamps.
- State DB `settings_hash` identity changes can invalidate existing completed exports only if you
  alter the hash inputs for non-chunked exports; avoid that and add tests ensuring old rows
  still match.
