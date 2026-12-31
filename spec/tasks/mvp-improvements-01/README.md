# MVP improvements 01 — task handoff pack

Baseline: `main` at `4818520` ("Mention the MCP interface in the README overview"), version `0.3.0`.
Created: 2026-12-31.

This folder turns the project review into independently implementable tasks. Each task file is a
complete handoff: context, exact touchpoints, required changes, acceptance criteria, tests and
verification. An agent should be able to pick one file, implement it, and open a focused PR
without reading the rest of this pack.

## Baseline facts (verified at handoff time)

- `npm ci && npm test` on Node 20: **341/341 tests pass**; `tsc` build is clean.
- Source: ~30k lines under `src/`, tests: ~19k lines under `test/`. TypeScript `strict: true`,
  no `any` / `@ts-ignore` in `src/`.
- `npm audit --omit=dev`: **2 vulnerabilities (1 high `ws`, 1 low `hono`)**.
- CI: `.github/workflows/ci.yml` runs tests, Docker build, non-root check and a 300 MB image
  budget on Ubuntu + Node 20 only. Release: `.github/workflows/release.yml` builds multi-arch
  GHCR on `v*` tags; no tags/releases exist yet.
- Repo state: single author, no tags, no releases, `package.json` is `"private": true` while
  declaring `exports`/`bin`.

## Tasks and order

| ID | Task | Priority | Depends on | Size |
| --- | --- | --- | --- | --- |
| [01](01-dependency-security.md) | Dependency security and automated updates | P0 | — | S |
| [02](02-mcp-write-mode-hardening.md) | Harden MCP write-mode surface | P0 | — | M |
| [03](03-persist-mcp-jobs.md) | Persist MCP background jobs in the state DB | P1 | 02 | M |
| [04](04-release-and-distribution.md) | Release, version and distribution | P1 | 01 | M |
| [05](05-quality-gates-and-ci-matrix.md) | Linting, coverage, CI matrix | P1 | — | S–M |
| [06](06-docs-and-version-sync.md) | Docs and metadata sync | P2 | 04 | S |
| [07](07-refactor-large-modules-dedup-toon.md) | Split large modules, dedupe TOON header parsing | P2 | — | M |
| [08](08-push-deletion-sync.md) | Push sync: detect and remove deleted messages | P2 | — | M–L |
| [09](09-incremental-chunked-outputs.md) | Incremental for chunked outputs | P3 | — | L |
| [10](10-broadcast-channel-listing.md) | List/export broadcast channels | P3 | — | M |

Recommended parallel waves:
1. **Wave 1:** 01, 02, 05 (touch mostly disjoint files).
2. **Wave 2:** 03 (after 02), 04 (after 01), 07.
3. **Wave 3:** 06 (after 04), 08, 10.
4. **Wave 4:** 09.

## Ground rules for every task

- Work from a fresh checkout: `npm ci && npm test` must be green before and after.
- Use a feature branch and one PR per task. Reference the task file in the PR description.
- **Do not change existing output bytes** (golden files under `test/golden/`) for behavior that is
  off by default or unrelated to the task. `test/golden.test.mjs` must keep passing unchanged
  unless the task explicitly says otherwise.
- Keep public behavior and docs in sync. If a CLI flag, MCP tool schema, config key or exit code
  changes, update the matching `docs/*.md` and README table in the same PR.
- Add tests for every behavior change. Tests must not contact Telegram or external HTTP; follow
  the existing mocks in `test/mcp*.test.mjs`, `test/push.test.mjs`, `test/cli.test.mjs`.
- Never log or persist secrets, session strings, API keys, message text or redaction maps in new
  code paths. New files containing PII or credentials must use mode `0600` and directories `0700`.
- If a task turns out to need a breaking change to durable formats (state DB, output schemas,
  sidecar, manifest), bump the relevant version in `src/core/schema.ts`, add a migration, and
  document the migration path. State DB is currently `STATE_SCHEMA_VERSION = 6`, output schema
  `OUTPUT_SCHEMA_VERSION = 1`.
- If a hard decision affects architecture, record an ADR under `spec/adr/` only if the repo adds
  that practice; otherwise document it in the relevant guide and the PR description.
- Stop and report if the task's assumptions do not match the code at your checkout.

## Definition of done (all tasks)

- [ ] `npm ci && npm test` passes on Node 20.
- [ ] New/updated tests cover the changed behavior and would fail without the change.
- [ ] Docs updated where behavior, flags, commands, limits or versions changed.
- [ ] No secrets or message text added to logs, state DB or fixtures.
- [ ] PR description lists: task file, behavior change, verification commands run, risks.
