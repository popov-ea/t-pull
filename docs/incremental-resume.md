# Incremental exports and resume

> Part of [telegram-export](../README.md). Related: [Formats](formats.md), [Headless CLI](cli.md), [Profiles](profiles.md).

## Incremental exports

`--incremental` appends messages that arrived after the last completed run to a finished single-file output. It supports JSONL, TOON, Markdown and SQLite, requires the same chat, fields, threading, range, format and output path as the completed run, and never runs a full export by itself: without a completed base it exits 2 with `Run a full export first.` The interactive app offers the same choice on the Mode screen and checks for a completed output before starting.

- JSONL appends to the final file; a torn trailing line is removed first. The next run treats the file as the source of truth.
- Markdown and TOON stage new records in `<output>.partial` and merge them into the final file only on success. Markdown adds an `## Incremental run · <timestamp> · <export_id>` separator and keeps the original bytes as a prefix. TOON updates `message_count` and adds `updated_at` and `last_run_id`, preserving `exported_at` and the original rows.
- SQLite inserts into the final database with `INSERT OR IGNORE`, keeps the FTS index in sync, preserves `export_meta.exported_at`, and updates `export_id`, `message_count`, `total_tokens` and `updated_at`.
- A no-op run writes nothing and reports `Nothing new; output unchanged.`
- Edited messages (same id, different content hash) are skipped with a warning until edit history is exported. Old rows and versions are not changed.
- Chunked and zstd-compressed outputs cannot be extended: the CLI exits 2 before connecting. `--incremental` cannot be combined with `--overwrite`, `--resume` or `--restart`.
- Markdown has no machine-readable message ids, so its verification is limited to the state checkpoint and the existence of the file. It also cannot recover parent text or ids from an earlier run, so a new reply to an older message is shown without a parent quote and may be marked as not exported. Use JSONL, TOON or SQLite when exact reply metadata matters.

The sidecar `<output>.meta.json` is updated only when a run actually adds messages. It keeps `schema_version: 1` and adds `mode` (`full` or `incremental`), `first_date`, `added`, `profile` (`{name, hash}` or `null`), `redaction` (`{mode, ids, map_hash}` or `null`) and `media` (`{mode, dir, files, bytes}` or `null`); existing readers can ignore the extra fields. A preset run additionally writes `preset: {name, rules_hash}` and `preset_schema_version: 1`; non-preset sidecars do not gain either key. `mode`, `first_message_date`, nullable `profile_name`/`profile_hash`, redaction provenance (`redaction`, `redact_ids`, `redactions_hash`), media provenance (`media_mode`, `media_files`, `media_bytes`) and preset provenance (`preset`, `preset_rules_hash`) are stored on every state row in schema version 6. Older state databases migrate in one transaction and keep their rows with `preset = 'none'`.

## Resume and partial files

An export writes to `<output>.partial` for a single file or `<output>.partial/` for a chunked export, then renames it to the final path only after a successful run. During the run it may also create temporary `.raw` or `.rows` files. Cancelling or failing keeps the partial output; a chunked partial also has `manifest.json` with `"status": "partial"`.

Resume is supported for:

- single-file JSONL without compression and without chunking;
- single-file SQLite.

It is not supported for TOON, Markdown, chunked exports or Zstandard-compressed exports. Delete or move their partial output before exporting to the same path, or use `--restart`.

- `--resume` continues an unfinished export. If nothing is unfinished, it prints `No unfinished export found; nothing to resume.` and exits 0.
- `--restart` abandons an unfinished export and starts over. It never deletes the final output, so `--overwrite` is still required when the final path exists.
- Without either flag, an existing unfinished export is a configuration error.
- Presets, formatter plugins and fast mode are not resumable.

How resume stays duplicate-free:

- JSONL uses the last complete line in the partial file as the source of truth and truncates a torn trailing line. If Message ID was not selected, only rows confirmed by the state checkpoint are kept, which may restart from an earlier checkpoint rather than risk duplicates.
- SQLite uses the partial database itself: rows, the unique message index and the full-text index are authoritative; the state checkpoint is used only to detect a database that fell behind.
- A resume reuses the same `export_id` and state row, and keeps message counts, bytes and tokens coherent.

In the TUI, Review checks for an unfinished export and offers Resume, Start over or Back.

Telegram rate limits up to five minutes are waited out automatically. Longer waits fail with an error and retain the partial file.
