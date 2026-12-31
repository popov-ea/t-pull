# Task 07 — Split large modules and dedupe TOON header parsing

- Priority: P2 · Size: M · Depends on: none
- Status: todo

## Context

Several modules have grown large and mix concerns, making changes risky:

| File | Lines (baseline) | Role |
| --- | ---: | --- |
| `src/cli/headless.ts` | 1973 | All CLI commands (export, push, list, profiles, login, etc.) in one file |
| `src/cli/args.ts` | 1434 | All flag parsing/validation for every command |
| `src/core/export.ts` | 1285 | Orchestration of fetch, format, media, redaction |
| `src/mcp/server.ts` | 1270 | All MCP tool registrations in one function |
| `src/mcp/text-source.ts` | 1189 | JSONL/TOON/Markdown parsing |
| `src/core/resume.ts` | 1182 | Resume logic |
| `src/core/profiles.ts` | 1146 | Profile schema/validation/IO |
| `src/core/incremental.ts` | 1082 | Incremental merge logic |

There is obvious duplicated parsing: the TOON `messages[N]{fields}:` header regex appears in both
`src/core/formatters.ts` (line ~737) and `src/core/incremental.ts` (line ~461), with similar
row/field-splitting logic around them. This is output-critical code covered by golden tests.

## Goal

Improve maintainability of the highest-churn modules with **behavior-preserving** refactors, and
remove duplicated output parsing helpers.

## Non-goals

- No behavior changes, no new flags, no output byte changes, no schema changes.
- Do not rewrite the CLI parsing library or replace Ink/React.
- Do not do a cosmetic whole-repo reformat.

## Required changes

1. **Characterization safety net first.** Before moving code, confirm `npm test` (including
   `test/golden.test.mjs`, `test/cli.test.mjs`, `test/incremental.test.mjs`,
   `test/resume-*.test.mjs`) is green. Add focused tests if any extracted function is not covered.
2. **Dedupe TOON parsing.** Extract the shared TOON header/row parsing (and the `.meta.json`/TOON
   metadata helpers if duplicated) into a single internal module (e.g. `src/core/toon-parse.ts`
   or similar), used by `formatters.ts`, `incremental.ts`, and `text-source.ts` where applicable.
   Keep exported functions/types compatible. Ensure behavior for quoted fields, escaped
   separators, empty fields, chunked vs single-file TOON and malformed input is identical; add
   unit tests for the helper.
3. **Split `src/cli/headless.ts`** into per-command/domain modules under `src/cli/` (suggested:
   `export-command.ts`, `push-command.ts`, `list-command.ts`, `login-command.ts`,
   `profile-command.ts`, shared output/progress helpers). Keep `headless.ts` as a thin dispatcher
   preserving the public entrypoint and exit codes. Do not change exported names used by
   `src/mcp.ts`/tests; update imports as needed.
4. **Split `src/cli/args.ts`** into shared options + per-command parsers only if it stays a clean
   mechanical move; otherwise at least extract the largest cohesive sections (push args, export
   args, profile args). Keep every validation message and exit code identical; `test/cli.test.mjs`
   and `test/mcp-export.test.mjs` are the contract.
5. **Split `src/mcp/server.ts`** tool registrations into domain registers (read/search,
   export/push jobs, resources/prompts, exports listing) called from `createMcpServer`. Keep tool
   names, descriptions, schemas, annotations and order stable; `test/mcp.test.mjs` and
   `test/mcp-export.test.mjs` must pass unchanged.
6. **Optional (only if time and confidence):** split `text-source.ts` by format parser. Skip if
   the diff becomes hard to review.
7. **Docs:** no user-facing behavior changes expected; if any file paths are referenced in docs
   (e.g., `docs/development.md`), update. Ensure `npm run build` emits declarations for all
   public entry points (`dist/headless.d.ts`, `dist/mcp.d.ts`, `dist/public/formatter.d.ts`).

## Acceptance criteria

- [ ] TOON header/row parsing lives in one module with direct unit tests; both formatters and
      incremental code use it.
- [ ] `headless.ts` and `server.ts` are thin dispatchers; no single command/registration logic
      remains duplicated.
- [ ] No behavior or output-byte changes: golden tests pass without updating fixtures.
- [ ] All existing tests pass unchanged (except import path updates if tests import internals
      directly — prefer not to change test files).
- [ ] `npm run build` succeeds and public exports are unchanged.

## Verification commands

```bash
npm ci && npm test
git diff --stat  # review that changes are mostly moves/imports, fixtures untouched
```

## Risks / notes

- This is a pure refactor; if you discover a latent bug, do not fix it silently — note it in the
  PR or open a follow-up task.
- Work in small commits per extraction to keep review possible.
- Watch for circular imports when extracting helpers; `core` modules should not import `cli` or
  `mcp`.
