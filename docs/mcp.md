# MCP server for AI clients

> Part of [t-pull](../README.md). Related: [Formats](formats.md), [Chunking](chunking.md), [Privacy](privacy.md), [Docker](docker.md).

`t-pull-mcp` is a [Model Context Protocol](https://modelcontextprotocol.io/) server for t-pull exports. It lets an AI client search messages, read context and threads, inspect metadata, **start Telegram exports and Qdrant pushes**, and then continue reading the resulting export.

MCP is the protocol between the AI client and this local process. The server does not call an LLM itself; the client decides when to use the tools.

## Read and write modes

By default the server has two capabilities:

- **Read:** open one existing export and expose search, context, threads, chats, topics and resources.
- **Write jobs:** start background `t-pull-cli export` and `t-pull-cli push` jobs through the saved t-pull session and state database.

Start with `--read-only` to disable Telegram and Qdrant access entirely. In that mode the server keeps the original read-only behavior: it only opens `--export`, SQLite and the state database are read with `readonly: true`, no jobs, live Telegram listing or profile-reading tools are registered.

Write mode is deliberately restricted by default:

- Formatter plugins are rejected unless the server was started with `--allow-plugins`.
- `profiles`, `preset_rules` and `redactions` must live inside `~/.config/t-pull` unless the server was started with `--allow-arbitrary-paths`.
- `output`, `media_dir` and push input paths are expanded with the normal path rules but rejected when they point into protected system locations (`/etc`, `/usr`, `/System`, `~/.ssh`, and similar).
- `start_export` and `start_push` accept `dry_run: true` to preview the exact CLI argv of a job without starting it.

In both modes:

- Media files are never opened. Only media metadata already stored in the export is returned.
- Message text returned to the client is capped at 4,000 characters per message; `truncated: true` marks a cut message. Search is capped at 50 results, context at 21 messages, and threads at 100 messages.
- stdout carries the MCP protocol; diagnostics go to stderr.

## Requirements and start

```bash
npm ci
npm run build

# Read an existing export and allow new export/push jobs.
node dist/mcp.js --export ./exports/chat.sqlite

# Start without an active export; the first successful export becomes active.
node dist/mcp.js

# Keep the old read-only behavior.
node dist/mcp.js --export ./exports/chat.sqlite --read-only
```

The npm bin is `t-pull-mcp`:

```bash
t-pull-mcp --export ~/exports/chat.sqlite
```

CLI options:

| Option | Meaning |
|---|---|
| `--export <path>` | Optional export to open at startup: SQLite, JSONL, TOON, Markdown or a chunked folder with `manifest.json`. `~` and relative paths are resolved. |
| `--state-db <path>` | State database used by `list_exports` and export jobs. Defaults to `T_PULL_STATE_DB` or `~/.config/t-pull/state.sqlite`. Export jobs write state rows here; the read tools open it read-only per request. |
| `--read-only` | Disable Telegram/Qdrant jobs and live Telegram chat/topic listing. Requires `--export`. |
| `--allow-plugins` | Allow `start_export` to load formatter plugins. Plugins execute with full trust and are disabled by default. |
| `--allow-arbitrary-paths` | Allow `profiles`, `preset_rules`, `redactions`, `media_dir` and job input paths outside `~/.config/t-pull`. By default the first three are confined to the config directory and the rest must not point into protected system locations. |
| `--verbose` | Log startup information to stderr. |
| `--help`, `--version` | Print and exit 0. |

A missing, unreadable, empty, corrupt or unsupported `--export` exits with code 2 and a clear message. There is no TUI and no Telegram login inside MCP. Export jobs reuse the credentials and session saved by `t-pull`.

## Supported formats

| Export | Format capability | IDs | Threads | Search | Media metadata |
|---|---|---|---|---|---|
| SQLite | `sqlite` | `native` when message IDs are present; synthetic `sqlite-NNNNNN` otherwise | `native` when `thread_root_id` is populated; otherwise approximate from `reply_to_id` | FTS5, with LIKE fallback | Yes when the `media` table exists |
| JSONL | `jsonl` | Native numeric IDs, otherwise synthetic `jsonl-NNNNNN` | Native when `thread_root_id` is present; otherwise approximate | Case-insensitive scan | From `media_*` fields |
| TOON | `toon` | Native numeric IDs, otherwise synthetic `toon-NNNNNN` | Same as JSONL | Case-insensitive scan | From `media_*` fields |
| Markdown | `markdown` | Synthetic `md-NNNNNN` only | Approximate, limited | Case-insensitive scan | From `Attachment:` lines |
| Chunked folder | `chunked` | Depends on the chunk format | Depends on the chunk format | Case-insensitive scan | Depends on the chunk format |

Chunked folders use `manifest.json` for chat metadata, date range fields, fields, threading and media provenance. Structured overlap messages are deduplicated by message ID; Markdown overlap is skipped by the manifest's `overlap_messages` count. Compressed (`.zst`) exports and compressed chunk folders are not supported by v1; decompress them first.

`describe_export` reports a `capabilities` object with `warnings`. Always read the warnings: they explain synthetic IDs, approximate threads, missing FTS and truncation.

### Markdown caveats

Markdown is a human-readable transcript, not a machine-readable export. The server parses the standard header, `> Replying to #id` lines, parent quotes, attachment lines and document separators on a best-effort basis. It does **not** invent native message IDs or reliable thread relationships. A multi-paragraph message may be split or merged based on blank lines, and an export with no sender/date fields has no message boundaries except blank lines.

For reliable IDs and threads, use SQLite, JSONL or TOON.

## Client configuration

### Claude Desktop

Add a server entry to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "t-pull": {
      "command": "node",
      "args": [
        "/absolute/path/to/t-pull/dist/mcp.js",
        "--export",
        "/absolute/path/to/exports/chat.sqlite"
      ]
    }
  }
}
```

To let `list_exports` see other exports, add `"--state-db", "/Users/you/.config/t-pull/state.sqlite"` to `args`.

### Cursor

Create `.cursor/mcp.json` in the project or edit the global MCP settings:

```json
{
  "mcpServers": {
    "t-pull": {
      "command": "node",
      "args": [
        "/absolute/path/to/t-pull/dist/mcp.js",
        "--export",
        "/absolute/path/to/exports/chat.sqlite"
      ]
    }
  }
}
```

### Docker

The image entrypoint stays the headless CLI. Start the MCP server explicitly with `node`:

For read-only use, mount the export and config read-only:

```bash
docker run -i --rm \
  -v "$PWD/exports:/data:ro" \
  -v t-pull-config:/home/telegram/.config/t-pull:ro \
  --entrypoint node \
  t-pull:local /app/dist/mcp.js --export /data/chat.sqlite --read-only
```

To let MCP start exports, mount `/data` and the config volume writable. The container must be able to write the output and the state database:

```bash
docker run -i --rm \
  -v "$PWD/exports:/data" \
  -v t-pull-config:/home/telegram/.config/t-pull \
  --entrypoint node \
  t-pull:local /app/dist/mcp.js --export /data/chat.sqlite
```

The image also contains a `/usr/local/bin/t-pull-mcp` symlink, so `--entrypoint t-pull-mcp` works with the same arguments. The container stays UID 10001; make bind mounts writable by that UID.

## Tools

Every result is JSON in a text content block. Read tools are marked `readOnlyHint: true`; `start_export`, `start_push` and `cancel_job` are write tools. `list_telegram_chats`, `list_telegram_topics`, `list_profiles` and all job tools are only available when jobs are enabled.

### Read tools

| Tool | Input | Result |
|---|---|---|
| `list_exports` | — | Array of completed/running state rows plus the current export. Fields: `export_id`, `chat_id`, `chat_title`, `output_path`, `format`, `status`, `message_count`, `last_message_id`, `updated_at`, `is_current`. Works without an active export when a state database is available. |
| `describe_export` | — | Current metadata, capabilities and warnings, message count and date range. |
| `search_messages` | `query`, `limit?`, `offset?`, `since?`, `until?`, `sender?`, `thread_root_id?` | `{ messages, has_more, next_offset, total? }`. `query` must not be empty. Limit is clamped to 50. `sender` matches name case-insensitively or sender ID exactly. Dates are inclusive; date-only values cover the whole day. |
| `get_message` | `id` | One message or a tool error. |
| `get_context` | `id`, `before?`, `after?` | `{ messages, before, after }` with ordered messages around the target. `before` and `after` are clamped to 10 each; the target plus 20 neighbours is the maximum. |
| `get_thread` | `id`, `limit?` | `{ messages, warning? }`, at most 100 messages. Approximate sources include a warning. |
| `list_chats` | — | Array of the current chat plus distinct chats from the state database. |
| `list_topics` | — | Array of the current topic plus topics for the same chat from the state database. |
| `list_telegram_chats` | `query?`, `limit?` | Live Telegram groups available to the saved session. Filter by id/title/username; up to 500. |
| `list_telegram_topics` | `chat` | Live forum topics for one group. |
| `list_profiles` | `profiles?` | Named export profiles from the profiles file. `profiles` must be inside `~/.config/t-pull` unless the server was started with `--allow-arbitrary-paths`. |

### Background jobs

Jobs run one at a time in a queue. `start_export` and `start_push` return immediately with a job id; poll `get_job_status`, and cancel with `cancel_job`.

| Tool | Input | Result |
|---|---|---|
| `start_export` | Full export option set: `chat?`, `output?`, `format?`, `fields?`, `compression?`, `threading?`, `topic?`, `since?`, `until?`, `limit?`, `overwrite?`, `max_tokens?`, `no_chunk?`, `tokenizer?`, `safety_margin?`, `chunk_overlap?`, `resume?`, `restart?`, `incremental?`, `fast?`, `redact?`, `redact_ids?`, `redactions?`, `media?`, `media_types?`, `media_max_size?`, `media_dir?`, `profile?`, `profiles?`, `preset?`, `preset_rules?`, `formatter?`, `formatter_options?`, `quiet?`, `dry_run?` | `{ job_id, kind, status, queue_position, created_at, poll_with }`. A successful normal export becomes the active export automatically. `formatter`/`formatter_options` require `--allow-plugins`; `profiles`, `preset_rules` and `redactions` must be inside `~/.config/t-pull` unless `--allow-arbitrary-paths`. `dry_run: true` returns the exact CLI argv without starting a job. |
| `start_push` | `input`, `collection`, `embeddings`, plus `target?`, `qdrant_url?`, `embedding_model?`, `embedding_url?`, `embedding_dimensions?`, `embeddings_file?`, `batch_size?`, `limit?`, `chat_id?`, `chat_title?`, `recreate?`, `quiet?`, `dry_run?` | `{ job_id, ... }`. Push results appear in `get_job_status`. `input` and `embeddings_file` must not point into protected system locations. `dry_run: true` returns the exact CLI argv without starting a job. |
| `cancel_job` | `job_id` | Job snapshot. A running job receives SIGINT and keeps its partial output. |
| `get_job_status` | `job_id?` | `status` (`queued`, `running`, `complete`, `failed`, `cancelled`), `progress`, `warnings`, `error`, `result`, `active_export_updated`, `active_export_error`. |
| `list_jobs` | — | All jobs known to this process. |

There is no `extra_args` escape hatch: every supported CLI option has a typed field in the schema, and unknown or raw arguments are ignored rather than forwarded. `dry_run: true` on either job tool returns the exact CLI argv (`{ dry_run, kind, command, args }`) without creating a job, so an AI client can show the user what will run before starting.

Example `start_export` arguments:

```json
{
  "chat": "Product community",
  "output": "/data/product-community.sqlite",
  "format": "sqlite",
  "threading": "nested"
}
```

A typical AI flow:

1. `list_telegram_chats` to find the group.
2. `list_telegram_topics` when the group is a forum.
3. `start_export` with `chat`, `output`, `format` and optional filters.
4. `get_job_status` until `status` is `complete`.
5. `describe_export` and `search_messages` now read the new export because `active_export_updated` is `true`.

A completed export becomes active only when MCP can read it as a normal chat export. Compressed `.zst`, formatter-plugin and preset outputs are left on disk but not activated; `get_job_status` reports `active_export_updated: false` and the reason.

Message IDs are decimal strings for native Telegram IDs. Synthetic IDs are stable only for the file they came from. Media objects contain `type`, `path`, `size`, `mime` and `sha256` when available; file contents are never returned.

## Resources

| URI | Contents |
|---|---|
| `t-pull://exports` | JSON form of `list_exports`. |
| `t-pull://export/metadata` | JSON form of the current export metadata. |
| `t-pull://export/manifest` | Chunk `manifest.json` for chunked exports, or the `.meta.json` sidecar for single-file text exports. SQLite has neither and returns a clear MCP error. |

## Prompts

| Prompt | Arguments | Purpose |
|---|---|---|
| `summarize_thread` | `thread_root_id` | Fetches the thread and asks for a concise summary with source IDs. |
| `find_decisions` | `query?` | Searches decision/agreement cues (or a custom query) and asks for decisions with source IDs. |
| `extract_action_items` | `query?` | Searches action cues (or a custom query) and asks for action items, owners and source IDs. |

Prompt messages prefix each source message with `[id]` so the model can cite exact messages.

## Limits

- 50 search results per call.
- 21 context messages including the target.
- 100 thread messages.
- 4,000 characters of text per message; longer text is cut and marked `truncated: true`.
- No media file contents, no attachments, no OCR and no live Telegram search inside read tools. A started export can fetch new messages through the normal CLI.
- One active export per server process. `start_export` can replace it after a successful run; `list_exports` shows other paths, but you cannot switch to an arbitrary path except through a new export.
- One export or push runs at a time; others wait in the in-memory queue.
- Job snapshots (status, timestamps, progress, warnings, errors, result and a SHA-256 hash of the CLI arguments — never the raw arguments, message text or secrets) are persisted in the state database table `mcp_jobs` and reloaded on restart, capped at the last 100 finished jobs. A job that was `queued` or `running` when the previous MCP process stopped is marked `interrupted` with a hint that partial output may remain on disk; it is not resumed automatically (use the CLI for resume). A job whose recorded child PID is still alive is left as `running` (PID reuse is not detected). Read-only mode never opens the state database for writing. Completed exports remain in the state database and on disk.
- A very large export can take minutes. Poll `get_job_status` instead of blocking the AI client.

## Security and privacy

Write mode is powerful but deliberately fenced: jobs run with the saved Telegram session and write to disk, so treat access to this MCP server like shell access to the account that runs it. The default write-mode surface is minimal:

- Formatter plugins are **disabled** unless the server was started with `--allow-plugins`. Plugins execute with full trust inside the exporter process; when you enable them, do not pass plugin paths you would not run yourself.
- `profiles`, `preset_rules` and `redactions` are **confined to `~/.config/t-pull`** unless the server was started with `--allow-arbitrary-paths`.
- `output`, `media_dir`, push `input` and `embeddings_file` are expanded with the normal path rules and **rejected when they point into protected system locations** (`/`, `/etc`, `/usr`, `/bin`, `/sbin`, `/System`, `/Library`, `/boot`, `/dev`, `/private/etc`, `/root`, `~/.ssh`, `~/.aws`, `~/.gnupg`). Full path allowlisting is not feasible for output and push inputs (they legitimately live anywhere the user keeps exports), which is why these fields get validation instead.
- There is no raw `extra_args` input; only the typed schema fields are forwarded to the CLI.
- `start_export` and `start_push` accept `dry_run: true` to preview the exact CLI argv without starting a job.
- Use `--read-only` for untrusted clients or when the AI only needs to read an existing export.
- The read tools never open media files and never return credentials or session data.
- Export and push jobs reuse `~/.config/t-pull/credentials.json` and the saved Telegram session through the normal CLI. They do not expose those values to the client.
- Redaction already applied to an export is preserved. New exports use the redaction settings passed to `start_export`.
- `start_push` sends exported text to the configured embedding provider and vectors/payloads to Qdrant. Use local Ollama or `--embeddings none` when text must not leave the machine.
- Logs and tool errors contain progress, counts and flag names, not message text, paths or secrets. Persisted job snapshots store an argv hash plus status, progress and result metadata; a result can include the output path reported by the CLI, but raw CLI arguments are never stored.
- Run the server as a dedicated OS user or container, keep the config volume private and protect the state database.
