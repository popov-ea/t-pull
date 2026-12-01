# Headless CLI reference

> Part of [t-pull](../README.md). Related: [Profiles](profiles.md), [Formats](formats.md), [Chunking](chunking.md), [Presets](presets.md), [Plugins](plugins.md), [Vector push](vector-push.md), [Media](media.md).

## Commands and examples

`t-pull-cli` runs without a TTY and is intended for scripts, cron jobs and servers. It never prompts for a phone number or code: sign in once with `t-pull`, then reuse the saved session and credentials.

```bash
t-pull-cli export --chat <id|@username|title> --output <path> [options]
t-pull-cli export --profile <name> [--profiles <path>] [options]
t-pull-cli push --input <path> --collection <name> --embeddings <provider> [options]
t-pull-cli list-chats [--json]
t-pull-cli list-topics --chat <id|@username|title> [--json]
t-pull-cli list-profiles [--json] [--profiles <path>]
t-pull-cli --help
t-pull-cli --version
```

With the npm script, put `--` before the command flags:

```bash
npm run cli -- export --chat "Release planning" --output ./release-planning.jsonl --format jsonl
npm run cli -- push --input ./release-planning.jsonl --collection release --embeddings openai
npm run cli -- list-chats --json
```

`--chat` accepts an exact Telegram group id (including negative ids such as `-1001234567890`), an `@username`, or a group title. Resolution tries an exact id, then an exact `@username`, then an exact title, then a unique case-insensitive title match. A missing or ambiguous query exits with code 2 and prints the candidates.

`list-chats --json` prints the array on stdout. Without `--json`, the human-readable table goes to stderr, keeping stdout reserved for machine-readable output.

`list-topics --json` prints `{chat_id, chat_title, username, is_forum, topics: [{id, title, pinned, closed}]}` on stdout. Without `--json`, one topic per line goes to stderr. A non-forum group exits 2. This command is also used by the MCP server to discover topic IDs.

`list-profiles --json` prints `[{name, chat, output, format, mode, fast, redaction, redact_ids, media, media_types, media_max_size, media_dir, preset, preset_rules, formatter, hash}]` on stdout; `mode` is `full`, `incremental` or `resume`, `fast` is a boolean, `redaction` is `none`, `basic` or `strict`, and `formatter` is the plugin module or `null`. Without `--json`, the table goes to stderr. A missing profiles file is an empty list with exit code 0; a malformed file exits 2.

## CLI options

| Option | Meaning |
|---|---|
| `--chat <id\|@username\|title>` | Group to export. Required unless the selected profile provides `chat`. |
| `--output <path>` | Output file, or folder when chunking. `~` expands to your home directory. Defaults to the configured output directory plus a slug and date, or to the profile output. |
| `--format <format>` | `toon`, `jsonl`, `markdown` or `sqlite`. |
| `--fields <list>` | `all`, or a comma-separated list of `id`, `date`, `sender_id`, `sender_name`, `reply_to_id`, `edited_at`. |
| `--compression <mode>` | `none` or `zstd`. Ignored for SQLite. |
| `--threading <mode>` | `flat`, `nested` or `both`. |
| `--topic <id>` | Forum topic id. `1` is General; the default is the entire group. Topic ids above 1 are rejected on groups without topics. |
| `--since <YYYY-MM-DD>` | Inclusive UTC start date. |
| `--until <YYYY-MM-DD>` | Inclusive UTC end date. |
| `--limit <n>` | Stop after a positive number of messages. For incremental runs, limit the messages added by that run. |
| `--overwrite` | Replace an existing final output. |
| `--max-tokens <n>` | Enable chunking with a token budget of at least 128. SQLite stays a single file. |
| `--no-chunk` | Disable chunking even when the config file enables it. |
| `--tokenizer <profile>` | `o200k`, `cl100k`, `claude`, `gemini` or `generic`. |
| `--safety-margin <0-50>` | Chunk budget safety margin percentage. |
| `--chunk-overlap <0-10>` | Messages repeated between chunks. |
| `--resume` | Continue an unfinished single-file JSONL or SQLite export. |
| `--restart` | Discard an unfinished export and start over. The final output is never deleted. |
| `--incremental` | Append new messages to an existing completed single-file output. Requires the same chat, settings and output path. Not available for chunked or zstd-compressed exports. |
| `--fast` | Opt-in fast fetch: an MTProto takeout session where possible plus bounded parallel range requests. Full text exports only: `--resume`, `--incremental` and `--media` other than `none` are rejected. The output is identical to a normal export. May hit account limits; no speed guarantee. CLI-only. |
| `--json-logs` | Machine-readable progress on stderr and a final summary object on stdout. |
| `--quiet` | Suppress human progress; errors are always printed. |
| `--redact <mode>` | `none`, `basic` or `strict`. Best-effort text redaction. `strict` also replaces names and usernames of senders seen during the run. |
| `--redact-ids <mode>` | `none`, `hash` or `placeholder`. Applies to `sender_id` only. Message ids, `reply_to_id` and `thread_root_id` stay numeric so resume, incremental exports and threading keep working. |
| `--redactions <path>` | Redaction map path. Auto-created with mode `0600`. Defaults to `T_PULL_REDACTIONS` or `~/.config/t-pull/redactions.json`. Allowed without a redaction mode, but then unused. |
| `--media <mode>` | `none`, `photos` or `all`. Default `none`. `photos` downloads photos only; `all` downloads photos and documents filtered by `--media-types`. |
| `--media-types <list>` | Comma-separated subset of `photo`, `video`, `audio`, `document`. Defaults to `photo` in photos mode and all four in all mode. Documents are classified by Telegram attributes and MIME: video, audio (including voice), or document. |
| `--media-max-size <bytes>` | Skip media whose declared size is larger. Positive whole number of bytes. Default `52428800` (50 MiB). |
| `--media-dir <path>` | Media directory. Defaults to `<output>.media` next to the output file or folder. Relative paths resolve against the current directory and `~` expands to your home directory. |
| `--profile <name>` | Apply defaults from a named profile. Flags and environment variables override profile values. |
| `--profiles <path>` | Profiles file path. Requires `--profile` for `export`. Defaults to `T_PULL_PROFILES` or `~/.config/t-pull/profiles.json`. |
| `--preset <name>` | `none`, `qa`, `decisions` or `action-items`. Replaces the normal export with a deterministic JSONL dataset: a header line with the system prompt, then one item per extraction. Forces JSONL, all fields and nested threading; chunking, resume and incremental are rejected. |
| `--preset-rules <path>` | Preset rules override JSON. A missing file uses the built-in English/Russian cues. Defaults to `T_PULL_PRESET_RULES` or `~/.config/t-pull/presets.json`. |
| `--formatter <module>` | Custom formatter plugin module: package name, relative path or absolute path. The plugin defines the output format. CLI-only; the TUI cannot apply plugin profiles. See [Formatter plugins](plugins.md). |
| `--formatter-options <json>` | JSON options passed to the plugin's `create()` function. May contain secrets: the exporter stores only a canonical SHA-256 hash. |

Defaults come from the selected profile, then the config file written by the TUI, then built-in defaults. The precedence is flags, then environment variables, then the profile, then the config file, then built-in defaults. The TUI reads profiles for Home → Profiles and writes them from Review with `s`, using the same file as `--profile`.

## Environment variables

| Variable | Meaning |
|---|---|
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | Telegram API credentials. They override `credentials.json`. |
| `T_PULL_STATE_DB` | State database path. The CLI and TUI share this state. |
| `T_PULL_PROFILES` | Profiles file path. `--profiles` overrides it. |
| `T_PULL_FORMAT` | `toon`, `jsonl`, `markdown` or `sqlite`. |
| `T_PULL_THREADING` | `flat`, `nested` or `both`. |
| `T_PULL_COMPRESSION` | `none` or `zstd`. |
| `T_PULL_FIELDS` | `all`, or a comma-separated field list. |
| `T_PULL_TOKENIZER` | `o200k`, `cl100k`, `claude`, `gemini` or `generic`. |
| `T_PULL_OUTPUT_DIR` | Default output directory. |
| `T_PULL_FAST` | `1`/`true`/`yes`/`on` enables the opt-in fast fetch; `0`/`false`/`no`/`off` disables it and overrides a fast profile. |
| `T_PULL_REDACT` | `none`, `basic` or `strict`. |
| `T_PULL_REDACT_IDS` | `none`, `hash` or `placeholder`. |
| `T_PULL_REDACTIONS` | Redaction map path. `--redactions` overrides it. |
| `T_PULL_MEDIA` | `none`, `photos` or `all`. |
| `T_PULL_MEDIA_TYPES` | Comma-separated `photo,video,audio,document` list. |
| `T_PULL_MEDIA_MAX_SIZE` | Maximum declared media size in bytes. |
| `T_PULL_MEDIA_DIR` | Media directory. `--media-dir` overrides it. |
| `T_PULL_PRESET` | `none`, `qa`, `decisions` or `action-items`. `--preset` overrides it. |
| `T_PULL_PRESET_RULES` | Preset rules override path. `--preset-rules` overrides it. |
| `T_PULL_FORMATTER` | Formatter plugin module. `--formatter` overrides it. |
| `T_PULL_FORMATTER_OPTIONS` | JSON options for the formatter plugin. `--formatter-options` overrides it. |

Invalid environment values are configuration errors and name the variable in the message. The pre-rename `TELEGRAM_EXPORT_*` names are accepted as aliases; when both forms are set, the `T_PULL_*` value wins.

## Exit codes

| Code | Meaning |
|---:|---|
| 0 | Success, `list-chats` or `list-topics` finished, `--resume` found nothing to resume, an incremental run found nothing new, or a push completed with nothing to do. |
| 2 | Configuration or usage error: bad flags, environment, profile, date, fields or topic; invalid or unwritable redaction map; missing credentials; unknown or ambiguous chat; output or partial conflict; missing or unverifiable incremental base; push input, options or collection vector size. |
| 3 | Authentication error: not signed in, or a fatal session error. Sign in once with `t-pull`. |
| 4 | Flood wait exhausted: Telegram asked the client to wait longer than it waits automatically, or fast mode exhausted its flood-wait retries. The partial output is kept. |
| 5 | The export failed or was cancelled after it started; the partial output is kept. For fast mode, a takeout or fetch failure after the fetch phase started. For push, an embedding or Qdrant failure after processing started. |
| 1 | Unexpected crash, not a normal CLI failure. |

## Fast mode (CLI-only)

`--fast` (or `T_PULL_FAST=1`, or `"fast": true` in a profile) is an opt-in fetch strategy for full text exports. It is never the default.

```bash
t-pull-cli export --chat "-1001234567890" --output ./chat.jsonl \
  --format jsonl --fast
```

- Fast mode asks for the oldest and newest message ids, splits the id range into contiguous blocks, and fetches up to four blocks concurrently with `messages.getHistory` or, for a topic, `messages.getReplies`. Each block is paginated with `minId`/`maxId` and `offsetId`.
- When Telegram allows it, the range requests run inside an MTProto takeout session (`account.initTakeoutSession` / `InvokeWithTakeout` / `account.finishTakeoutSession`). If a takeout session is unavailable, the export prints a warning and continues with parallel requests without one. `TAKEOUT_INVALID` and `TAKEOUT_REQUIRED` are reported clearly. A very long `TAKEOUT_INIT_DELAY` (over 15 minutes) also falls back instead of blocking the CLI for hours; short delays are retried with jitter.
- Results are deduplicated by message id and sorted ascending before the existing formatter pipeline, so filters, presets, plugins, chunking and redaction behave exactly as in a normal export. The same settings and messages produce byte-identical output; fast mode does not change `hashSettings()` and is not recorded in the sidecar.
- Fast mode buffers the fetched message list in memory before it creates the writer and the state row. A very large chat therefore needs enough RAM for all its text, and a failed fetch leaves no partial output or state row behind.
- Full exports only: `--resume` and `--incremental` (including a profile mode) exit 2 before connecting. Media downloads are not takeout-aware, so `--media` other than `none` also exits 2. `--restart` is allowed.
- A `FLOOD_WAIT_<seconds>` while fetching waits the requested time and retries the same page. After three flood waits or 15 minutes of total waiting the CLI exits 4. Flood waits during takeout initialization are retried the same way. The fetch runs before the writer and the state row are created, so a failed fast fetch leaves no partial output and no zombie state row.
- Fast mode is advanced: parallel requests and takeout sessions may hit account limits. It has no speed guarantee, and this repository contains no live Telegram benchmark because that needs your own credentials and account. Correctness, ordering, deduplication and concurrency are covered with mock clients.
- The TUI has no fast toggle and does not run fast mode. Fast profiles are CLI-only: the Profiles screen shows `fast (CLI-only)` and blocks applying them. Use `t-pull-cli export --profile <name>` for those profiles.
- Output and error behaviour is otherwise unchanged: exit 3 for authentication failures, 4 for exhausted flood waits, and 5 for a fetch or takeout failure after the run started.
