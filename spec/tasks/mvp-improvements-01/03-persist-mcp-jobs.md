# Task 03 — Persist MCP background jobs in the state DB

- Priority: P1 · Size: M · Depends on: 02
- Status: todo

## Context

MCP background jobs (`start_export`, `start_push`) are managed by `JobManager` in
`src/mcp/jobs.ts`. Jobs live in an in-memory `Map` (`maxFinishedJobs` limits finished ones);
running jobs are killed/abandoned when the MCP process exits. The docs say:

- `docs/limitations.md`: "Jobs run one at a time, are tracked in memory and are lost when the
  process exits; completed outputs remain on disk and in the state database."
- `docs/mcp.md` documents the job tools (`get_job_status`, `list_jobs`, `cancel_job`).

Completed exports already persist into the central state DB (`src/core/state.ts`, table
`exports`, `STATE_SCHEMA_VERSION = 6` in `src/core/schema.ts`). The MCP server reads that DB via
`src/mcp/state-db.ts` (`readStateExports`), opened read-only with `query_only = ON`.

This makes the headline MCP workflow fragile: restarting Claude Desktop/Cursor loses job
history, progress and failure reasons. A restart also leaves orphaned "running" state nowhere
visible, while the CLI child may still have left partial files on disk.

## Goal

Persist job snapshots in the state DB so job history, status, progress, warnings and errors
survive MCP restarts, with a clear recovery rule for jobs that were running when the server
stopped.

## Non-goals

- Do not turn MCP into a daemon or a job scheduler; jobs still run in-process and sequentially.
- Do not persist stdout/stderr tails or message content (privacy: job warnings/errors must not
  contain chat text; verify before writing).
- Do not change export output formats or golden files.

## Required changes

1. **Schema.** Add a `mcp_jobs` table (or `jobs`) to the state DB in `src/core/state.ts`:
   columns to cover `job_id` (PK), `kind`, `status`, `args_hash` or sanitized arg summary,
   `created_at`, `started_at`, `finished_at`, `progress_json`, `warnings_json` (capped),
   `error`, `hint`, `exit_code`, `result_json`, `active_export_updated`,
   `active_export_error`, `cli_pid` (nullable), `updated_at`. Add an index on `updated_at`.
   Bump `STATE_SCHEMA_VERSION` to 7 and add a migration in the existing migration path
   (verify how migrations 1→6 work around lines 370–520 of `src/core/state.ts`).
   Never store raw argv if it can contain secrets (API keys come from env, but paths/URLs may be
   sensitive; prefer sanitized summary or hash plus non-secret fields).
2. **JobManager persistence.** Extend `JobManager` with an optional writer/store injected via
   `JobManagerOptions` (keep it optional so unit tests and direct construction still work).
   Persist on every state transition and progress update (throttle progress writes so high
   frequency progress does not hammer SQLite; e.g. flush at most every 500 ms plus on terminal
   transitions). Use `better-sqlite3` with WAL/DELETE mode consistent with existing state DB
   settings; set `busy_timeout`.
3. **Restart recovery.** At startup (`createMcpServer` / `JobManager` init), load persisted jobs:
   - terminal jobs (`complete`, `failed`, `cancelled`) are returned by `list_jobs` and
     `get_job_status` after restart;
   - jobs persisted as `queued`/`running` whose process no longer exists become `failed` (or a new
     `interrupted` status if you add one consistently across types/docs) with a clear `error`
     and hint that the server restarted and any partial output remains on disk. Do not
     automatically resume them in this task (resume is a CLI feature).
   - guard against two MCP servers sharing a state DB: check child PID liveness where possible
     (`process.kill(pid, 0)`); if alive, do not mark it failed. Note the limitation if PID reuse
     is possible.
   - trim old finished jobs to a reasonable cap (e.g. keep last 100) during startup or on insert.
4. **MCP server wiring.** Pass a store backed by the MCP `stateDbPath` into `JobManager` in
   `src/mcp/server.ts`. `list_jobs` should report both live and persisted jobs without duplicates.
   Ensure read-only mode never opens/writes the state DB for jobs (read-only `readStateExports`
   path stays read-only).
5. **Tests.** Add tests (in `test/mcp-export.test.mjs` or a new `test/mcp-jobs-persistence.test.mjs`):
   - a completed job snapshot survives constructing a new `JobManager`/server with the same temp
     state DB;
   - a job left `running` in the DB is marked interrupted/failed on load with the documented
     error;
   - progress updates are persisted (bounded write count or check final state);
   - no secrets/message text in persisted columns (assert on stored row with fake job args);
   - state DB migration from v6 to v7 preserves existing exports rows;
   - `list_jobs`/`get_job_status` after restart return persisted snapshots.
6. **Docs.** Update `docs/limitations.md` (MCP limits), `docs/mcp.md` (job lifetime and restart
   behavior), and `docs/privacy.md` (what job metadata is stored; confirm no message text).

## Acceptance criteria

- [ ] Job snapshots are written to the state DB and reloaded across server restarts.
- [ ] Running jobs from a dead process are reported as interrupted/failed with a clear message.
- [ ] State DB migration from `STATE_SCHEMA_VERSION = 6` is covered by a test.
- [ ] No message text, credentials or API keys are stored in the new table.
- [ ] Read-only MCP mode remains read-only and never creates/writes the state DB.
- [ ] Docs updated; `npm ci && npm test` passes.

## Verification commands

```bash
npm ci && npm test
```

## Risks / notes

- Concurrency: `src/core/state.ts` uses `journal_mode = DELETE`, `synchronous = NORMAL` and
  `busy_timeout = 5000`. Match these to avoid lock contention with long CLI child processes that
  also write the state DB.
- A running CLI child writes its own export row to the same DB; keep job-table writes short and
  wrapped in transactions where practical.
- If you choose an `interrupted` status, update `JobStatus` in `src/mcp/jobs.ts` and every switch
  on job status in server/tests/docs.
