# Profiles and automation

> Part of [telegram-export](../README.md). Related: [Headless CLI](cli.md), [Interactive TUI](tui.md), [Presets](presets.md), [Plugins](plugins.md).

Profiles are reusable JSON defaults, useful for cron jobs and RAG pipelines. The default file is `~/.config/telegram-export/profiles.json`; override it with `TELEGRAM_EXPORT_PROFILES` or `--profiles <path>`. Profiles are JSON only. The repository ships `schema/profiles.schema.json` (Draft 2020-12) for editors; runtime validation is built in and does not need a schema library.

```json
{
  "$schema": "./profiles.schema.json",
  "schema_version": 1,
  "profiles": {
    "weekly-rag": {
      "chat": "-1001234567890",
      "output": "./exports/weekly.jsonl",
      "format": "jsonl",
      "fields": ["id", "date", "sender_id", "sender_name", "reply_to_id", "edited_at"],
      "chunking": false,
      "tokenizer": "o200k",
      "safety_margin": 0,
      "chunk_overlap": 0,
      "incremental": true,
      "resume": false,
      "quiet": true,
      "json_logs": false,
      "redact": "strict",
      "redact_ids": "hash",
      "redactions": "~/.config/telegram-export/redactions.json",
      "media": "photos",
      "media_types": ["photo"],
      "media_max_size": 52428800,
      "media_dir": "./exports/weekly.media"
    }
  }
}
```

```bash
telegram-export-cli export --profile weekly-rag
telegram-export-cli export --profile weekly-rag --format markdown --overwrite
telegram-export-cli list-profiles --json
```

Profiles saved from Review use the same JSON format. They include the selected group id as `chat`, the resolved output path, format, fields, compression, threading, the forum `topic` when one is selected, range values, chunking and tokenizer settings, `incremental` when the run mode is Incremental append, `preset` (and a custom `preset_rules`) when a preset is selected, and `redact`/`redact_ids`/`redactions` when redaction is enabled. `overwrite` is written only for full exports. A preset profile is saved with JSONL, all six fields, nested threading and chunking off, matching the forced settings. The TUI applies the settings and uses the profile chat as the initial group filter; the profile output and forum topic are used only after you select a group that matches the chat by id, `@username` (case-insensitive, leading `@` optional) or title (case-insensitive).

- `chat` and `output` are optional. `output` follows the same rules as `--output`: relative paths resolve against the current directory and `~` expands to your home directory. `--chat` is still required when neither the profile nor the flag provides one.
- `fields` accepts `"all"` or a duplicate-free array of the six metadata fields. Export resolution applies the canonical field order.
- `max_tokens` must be at least 128 and implies chunking. `chunking: true` without `max_tokens` uses the configured budget; `chunking: false` with `max_tokens` is rejected. `--no-chunk` disables chunking even when the profile enables it.
- `incremental` and `resume` are mutually exclusive. With no explicit `--incremental`, `--resume` or `--restart` flag, the profile selects the run mode. `--restart` starts a full export and overrides either profile mode.
- `fast` selects the opt-in fast fetch strategy for that profile. It cannot be combined with `resume`, `incremental` or `media` other than `none`; the CLI rejects those combinations with exit code 2 before connecting. Fast mode changes only how messages are fetched and is not part of `hashSettings()`, but it is part of the profile provenance hash. The TUI blocks fast profiles with a CLI-only notice and has no toggle.
- `quiet`, `json_logs`, `overwrite` and `chunking` are defaults; the matching flags can still enable them.
- `redact`, `redact_ids` and `redactions` mirror the flags. A profile that enables redaction creates or validates its map before connecting to Telegram. `redact_ids` may be set without `redact` for ids-only profiles. The redaction values are part of the profile hash, so changing them changes the profile provenance.
- `media`, `media_types`, `media_max_size` and `media_dir` mirror the media flags. `media_types` must be a non-empty duplicate-free array. An explicit `media_dir` is validated before connecting to Telegram. TUI profiles saved from Review include these keys only when media is enabled; the Media screen applies them and never edits an explicit `media_dir`.
- `preset` (`none`, `qa`, `decisions` or `action-items`) and `preset_rules` select a structured extraction preset and its rules file. A preset profile cannot set a non-JSONL `format`, `chunking`/`max_tokens`, `incremental` or `resume`. Applying one in the TUI sets the Preset screen selection and skips Fields, Format, Threading, Chunking and Mode. The screen loads and validates `preset_rules` (or the default path) before continuing.
- `formatter` is `{ "module": "...", "options": { ... } }` and selects a formatter plugin. A formatter profile cannot set `format`, `compression: zstd`, `chunking`/`max_tokens`, `incremental`, `resume` or `preset`; plugin exports force `format: plugin`, all fields, nested threading, compression none and chunking off. Options may contain secrets and are never printed or persisted: only a canonical SHA-256 hash is stored, and `list-profiles` shows the module only. Plugin profiles are CLI-only in the TUI: the Profiles screen shows the module and blocks applying them instead of running local code.
- Unknown keys, wrong types, unsupported `schema_version` values and invalid enums, dates or ranges fail with exit code 2 before connecting to Telegram. Errors name the exact field, for example `profiles.weekly-rag.format`.
- The profile is resolved before the config file: flags override environment variables, environment variables override the profile, the profile overrides `config.json`, then built-in defaults apply.
- A profile is provenance, not export identity. `hashSettings()` and resume/incremental matching are unchanged, so a profile and the equivalent flags produce the same data. The SHA-256 profile hash is stored in the state database, the `.meta.json` sidecar, SQLite `export_meta` and the chunk manifest, never in data rows. It covers the canonical profile object and its name, ignores `$schema` and the file path, is stable across object key order, and keeps array order as written.

## Cron example

```cron
# Every Monday at 03:00, using the session/config in the account's home directory.
0 3 * * 1 cd /opt/telegram-export && /usr/bin/node dist/headless.js export --profile weekly-rag --quiet
```

Cron runs with a minimal environment. Ensure `HOME` points to the account that owns `~/.config/telegram-export/`, or pass explicit `TELEGRAM_EXPORT_PROFILES` and `TELEGRAM_EXPORT_STATE_DB` paths. Sign in once interactively before scheduling the job.
