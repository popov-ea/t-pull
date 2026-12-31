# Task 02 — Harden MCP write-mode surface

- Priority: P0 · Size: M · Depends on: none
- Status: todo

## Context

The MCP server has two modes: read-only (`--read-only`) and write mode (default without the
flag), which can start background Telegram exports and Qdrant pushes through the headless CLI
using the saved Telegram session.

In write mode, `start_export` and `start_push` accept:

- `extra_args: string[]` — arbitrary raw CLI arguments appended after the validated options.
  `safeExtraArgs()` in `src/mcp/cli.ts` (lines ~105–125) only blocks `--help`, `-h`, `--version`,
  `-v` and `--json-logs`. Everything else passes through, including flags that override paths or
  invoke plugin modules.
- `formatter` — path to a formatter plugin module. Plugins execute with full trust inside the
  exporter process (`src/core/plugin-formatter.ts`, `src/core/plugins.ts`).
- Arbitrary filesystem paths for `output`, `profiles`, `redactions`, `preset_rules`,
  `media_dir`, `embeddings_file`, and `input`.

The read tools return exported chat text to the MCP client. A prompt-injected instruction in a
chat message could therefore make an AI client start an export with `formatter` pointing at an
arbitrary local module path, or write outputs anywhere the user can write. The docs warn that
write mode is full-trust, and `--read-only` exists, but the schema gives the client far more
surface than the tool descriptions imply.

Touchpoints:

- `src/mcp/server.ts` — tool schemas `start_export` (~line 793) and `start_push` (~line 950),
  `SERVER_INSTRUCTIONS`, tool descriptions.
- `src/mcp/cli.ts` — `ExportToolInput`, `PushToolInput`, `safeExtraArgs`, `buildExportArgs`,
  `buildPushArgs`.
- `src/mcp.ts` — CLI options and help text.
- `test/mcp-export.test.mjs`, `test/mcp.test.mjs` — existing MCP tool/arg tests.
- `docs/mcp.md`, `docs/privacy.md`, `README.md` (MCP bullet).

## Goal

Make the MCP write-mode security boundary explicit, minimal and testable without breaking the
legitimate read/search/export/push workflow.

## Non-goals

- Do not implement sandboxing for formatter plugins in this task.
- Do not change the CLI's own flag surface; this is about what the MCP server permits a remote/AI
  client to pass.
- Do not persist jobs here (separate task 03).

## Required changes

1. **Remove or strictly allowlist `extra_args`.**
   Preferred: remove `extra_args` from the MCP tool input schemas entirely (it is only "forward
   compatibility"). If you keep it for compatibility, validate it against an explicit allowlist
   of flag names that have no representation in the typed schema, reject any positional
   arguments, reject unknown flags and reject flags that can appear only once as duplicates.
   Deny at minimum: `--output`, `--chat`, `--formatter`, `--profiles`, `--profile`, `--redactions`,
   `--preset-rules`, `--media-dir`, `--input`, `--overwrite`, and all help/version/log-management
   flags. Document the allowlist in `docs/mcp.md`.
2. **Gate high-risk options behind an explicit server-side opt-in.**
   Add a CLI flag to `t-pull-mcp` (suggested `--allow-plugins` and/or
   `--allow-arbitrary-paths`; pick clear names and document them). Default write mode should
   reject `start_export` inputs that set `formatter`; the tool description and
   `SERVER_INSTRUCTIONS` must say plugins are disabled unless the server was started with the
   flag. Also consider keeping `profiles`/`preset_rules`/`redactions` disabled unless the path
   is inside the configured config directory (`~/.config/t-pull` or `$T_PULL_CONFIG_DIR` if it
   exists — check `src/core/config.ts`) or the flag is set. At minimum, `formatter` must be gated;
   if path gating is too invasive, document clearly why and add validation that paths are
   absolute/expanded via the same `expandPath` helper and do not point into `/etc`, `~/.ssh`,
   etc. Do not invent an incomplete denylist if an allowlist is feasible.
3. **Confirmation/dry-run for write jobs (recommended).**
   Add a safe default or opt-in mode such as `--confirm-jobs` (or a `dry_run: true` parameter on
   `start_export`/`start_push` that returns the exact argv/job preview without starting). Pick one
   and implement it; the goal is that an AI client cannot silently start a destructive/mutating
   job without an explicit user step. Keep the existing default behavior documented and tested.
   If you decide confirmation is out of scope, state the reasoning in the PR and ensure at least
   the gating in items 1–2 is done.
4. **Tighten tool annotations/descriptions.** Ensure `WRITE_ANNOTATIONS` (destructive, open-world)
   remain accurate and the descriptions warn that jobs use the saved Telegram session and write
   to disk. Keep `--read-only` behavior unchanged.
5. **Tests.** In `test/mcp-export.test.mjs` / `test/mcp.test.mjs`:
   - `tools/list` no longer exposes `extra_args` (or the schema rejects forbidden flags).
   - `start_export` with `formatter` fails with a clear error when the opt-in flag is absent and
     succeeds in a fake-CLI test when the flag is present.
   - Rejected `extra_args` cases: `--formatter`, `--profiles`, `--output`, unknown flag,
     positional argument, duplicate flag.
   - `tools/list` / read-only mode unchanged.
6. **Docs.** Update `docs/mcp.md` (security model, new flags, removed/restricted options),
   `docs/privacy.md` (MCP write-mode paragraph), and README MCP bullet if commands changed.

## Acceptance criteria

- [ ] A default write-mode MCP client cannot pass arbitrary CLI flags or load a formatter plugin
      unless the server was explicitly started with the opt-in flag.
- [ ] Behavior is covered by tests using the existing fake CLI harness; no live Telegram/network.
- [ ] `--read-only` still hides all write/job tools and requires `--export`.
- [ ] Help text and docs list new flags and the restriction.
- [ ] `npm ci && npm test` passes.

## Verification commands

```bash
npm ci && npm test
node dist/mcp.js --help
# Manual schema check with existing test helpers or:
node -e 'import("./dist/mcp/server.js").then(async m => { const h = m.createMcpServer({ exportPath: "test/golden/…", readOnly: false }); console.log(h.sources); h.close(); })'
```

## Risks / notes

- Do not break existing MCP tests that assert the full option mapping
  (`"MCP maps the full export and push option sets to CLI flags"` around line 165 of
  `test/mcp-export.test.mjs`); update them deliberately to the new contract.
- Keep error messages free of echoed message content or secrets; reuse `safeToolError`.
- Update `SERVER_INSTRUCTIONS` so AI clients know what is disabled.
