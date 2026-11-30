# MCP server for AI clients

> Part of [telegram-export](../README.md). Related: [Formats](formats.md), [Chunking](chunking.md), [Privacy](privacy.md), [Docker](docker.md).

`telegram-export-mcp` is a read-only [Model Context Protocol](https://modelcontextprotocol.io/) server over an **existing** export. It lets an AI client search messages, read context and threads, and inspect export metadata without connecting to Telegram.

## Read-only guarantees

- No Telegram connection, credentials, session or API calls.
- No export, push, edit, delete or state-database writes.
- The only export files read are the `--export` path, its adjacent `.meta.json` sidecar, and chunk files listed by a chunked export's `manifest.json`.
- SQLite exports and the optional state database are opened with `readonly: true`.
- Media files are never opened. Only media metadata already stored in the export is returned.
- Message text returned to the client is capped at 4,000 characters per message; `truncated: true` marks a cut message. Search is capped at 50 results, context at 21 messages, and threads at 100 messages.

The server speaks MCP over **stdio** only. stdout carries the MCP protocol; diagnostics go to stderr.

## Requirements and start

```bash
npm ci
npm run build
node dist/mcp.js --export ./exports/chat.sqlite
```

The npm bin is `telegram-export-mcp`:

```bash
telegram-export-mcp --export ~/exports/chat.sqlite
```

CLI options:

| Option | Meaning |
|---|---|
| `--export <path>` | Required. A SQLite, JSONL, TOON or Markdown file, or a chunked folder with `manifest.json`. `~` and relative paths are resolved. |
| `--state-db <path>` | Optional read-only state database used by `list_exports`. Defaults to `TELEGRAM_EXPORT_STATE_DB` or `~/.config/telegram-export/state.sqlite`. |
| `--verbose` | Log startup information to stderr. |
| `--help`, `--version` | Print and exit 0. |

A missing, unreadable, empty, corrupt or unsupported export exits with code 2 and a clear message. There is no TUI and no Telegram login.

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
    "telegram-export": {
      "command": "node",
      "args": [
        "/absolute/path/to/telegram-export/dist/mcp.js",
        "--export",
        "/absolute/path/to/exports/chat.sqlite"
      ]
    }
  }
}
```

To let `list_exports` see other exports, add `"--state-db", "/Users/you/.config/telegram-export/state.sqlite"` to `args`.

### Cursor

Create `.cursor/mcp.json` in the project or edit the global MCP settings:

```json
{
  "mcpServers": {
    "telegram-export": {
      "command": "node",
      "args": [
        "/absolute/path/to/telegram-export/dist/mcp.js",
        "--export",
        "/absolute/path/to/exports/chat.sqlite"
      ]
    }
  }
}
```

### Docker

The image entrypoint stays the headless CLI. Start the MCP server explicitly with `node`:

```bash
docker run -i --rm \
  -v "$PWD/exports:/data:ro" \
  -v telegram-export-config:/home/telegram/.config/telegram-export:ro \
  --entrypoint node \
  telegram-export:local /app/dist/mcp.js --export /data/chat.sqlite
```

The image also contains a `/usr/local/bin/telegram-export-mcp` symlink, so `--entrypoint telegram-export-mcp` works with the same arguments. Mount exports read-only. The container stays UID 10001.

## Tools

All tools have `readOnlyHint: true`, `idempotentHint: true` and `openWorldHint: false`. Every result is JSON in a text content block.

| Tool | Input | Result |
|---|---|---|
| `list_exports` | — | Array of completed/running state rows plus the current export. Fields: `export_id`, `chat_id`, `chat_title`, `output_path`, `format`, `status`, `message_count`, `last_message_id`, `updated_at`, `is_current`. Returns the current export alone when the state database is missing or unreadable. |
| `describe_export` | — | Current metadata, capabilities and warnings, message count and date range. |
| `search_messages` | `query`, `limit?`, `offset?`, `since?`, `until?`, `sender?`, `thread_root_id?` | `{ messages, has_more, next_offset, total? }`. `query` must not be empty. Limit is clamped to 50. `sender` matches name case-insensitively or sender ID exactly. Dates are inclusive; date-only values cover the whole day. |
| `get_message` | `id` | One message or a tool error. |
| `get_context` | `id`, `before?`, `after?` | `{ messages, before, after }` with ordered messages around the target. `before` and `after` are clamped to 10 each; the target plus 20 neighbours is the maximum. |
| `list_chats` | — | Array of the current chat plus distinct chats from the state database. |
| `list_topics` | — | Array of the current topic plus topics for the same chat from the state database. |
| `get_thread` | `id`, `limit?` | `{ messages, warning? }`, at most 100 messages. Approximate sources include a warning. |

Message IDs are decimal strings for native Telegram IDs. Synthetic IDs are stable only for the file they came from. Media objects contain `type`, `path`, `size`, `mime` and `sha256` when available; file contents are never returned.

## Resources

| URI | Contents |
|---|---|
| `telegram-export://exports` | JSON form of `list_exports`. |
| `telegram-export://export/metadata` | JSON form of the current export metadata. |
| `telegram-export://export/manifest` | Chunk `manifest.json` for chunked exports, or the `.meta.json` sidecar for single-file text exports. SQLite has neither and returns a clear MCP error. |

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
- No media file contents, no attachments, no OCR, no live Telegram search.
- Only one configured export per server process. Use `list_exports` to discover other paths, then start another server process for one of them.

## Security and privacy

The server is deliberately local and read-only. It does not read `credentials.json`, the Telegram session, profiles, redaction maps or any path supplied by the client. Redaction already applied to the export is preserved because the server reads the exported data as-is. The state database is read for export listings only; missing or corrupt state database files do not prevent reading the export. Logs never include message text.
