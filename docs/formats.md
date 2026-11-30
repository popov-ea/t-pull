# Output formats and examples

> Part of [telegram-export](../README.md). Related: [Chunking](chunking.md), [Threading](threading.md), [Media](media.md), [Headless CLI](cli.md).

## Supported formats

The Format screen and `--format` choose one of four built-in formats:

| Format | Best for | What it writes |
|---|---|---|
| **TOON** (default) | Structured LLM input | Compact tabular records with the same fields as JSONL, usually fewer tokens. See [toonformat.dev](https://toonformat.dev/). |
| **JSONL** | Pipelines and compatibility | One JSON object per line. Streamable and easy to re-process. Not a single JSON array. |
| **Markdown** | Reading and sharing | Readable transcript with bold senders, dates, message blocks and optional parent quotes. |
| **SQLite** | Search, RAG and analysis | One database with `messages`, a `messages_fts` full-text index and a `threads` view. Media adds a `media` table. |

Text formats can be compressed with **Zstandard**. SQLite is never compressed. Chunking turns TOON, JSONL or Markdown into a folder of chunks plus `manifest.json`; SQLite stays one database. A CLI-only formatter plugin can write its own single-file text format.

```bash
zstd -d release-planning.jsonl.zst
```

JSONL is the right answer to "export Telegram messages to JSON" when you want a stream. To turn a JSONL file into a JSON array:

```bash
jq -s . release-planning.jsonl > release-planning.json
```

Single-file JSONL, TOON and Markdown exports also write `<output>.meta.json` with schema and export metadata. Chunked exports record schema version, export ID, token counts, message ranges and per-chunk SHA-256 in `manifest.json`. SQLite stores its metadata in `export_meta`.

## Output examples

The examples below use the same four-message conversation to show each built-in format and a chunked output.

### Metadata fields

`text` is always present. Selected metadata fields are added when Telegram provides them:

| Field | Meaning |
|---|---|
| `id` | Telegram message ID |
| `date` | UTC timestamp, ISO 8601 |
| `sender_id` | Sender ID as a string |
| `sender_name` | Display name when available |
| `reply_to_id` | ID of the message this one replies to |
| `edited_at` | UTC timestamp of the last edit, when edited |

JSONL and TOON include only selected fields and omit unavailable ones. SQLite always creates all columns and stores unselected or unavailable values as `NULL`. Markdown renders sender, date and reply target only when those fields are selected; Both always keeps the `Replying to` line. Parent quotes in Nested/Both use the same sender/date selection. In Nested/Both, the three automatic thread fields are added after the selected fields for JSONL and TOON.

### Example conversation

All examples below use the same group (`Release planning`) and the same four messages. They include two replies, `#release`/`#planning` hashtags, `@alex`/`@maria` mentions and one edited message.

| id | date (UTC) | sender | reply_to | edited_at | text |
|---:|---|---|---:|---|---|
| 101 | 2026-01-15 10:00 | Alex | — | — | Morning! The #release is scheduled for 15:00. @maria please prepare the notes. |
| 102 | 2026-01-15 10:03 | Maria | 101 | — | Thanks @alex. I'll add the notes to #planning. |
| 103 | 2026-01-15 10:04 | Alex | — | 10:06 | Here is the agenda for the call. |
| 104 | 2026-01-15 10:07 | Dmitry | 102 | — | 16:00 works for me. See #release for the updated link. |

#### JSONL

```json
{"text":"Morning! The #release is scheduled for 15:00. @maria please prepare the notes.","id":101,"date":"2026-01-15T10:00:00.000Z","sender_id":"1001","sender_name":"Alex"}
{"text":"Thanks @alex. I'll add the notes to #planning.","id":102,"date":"2026-01-15T10:03:00.000Z","sender_id":"1002","sender_name":"Maria","reply_to_id":101}
{"text":"Here is the agenda for the call.","id":103,"date":"2026-01-15T10:04:00.000Z","sender_id":"1001","sender_name":"Alex","edited_at":"2026-01-15T10:06:00.000Z"}
{"text":"16:00 works for me. See #release for the updated link.","id":104,"date":"2026-01-15T10:07:00.000Z","sender_id":"1003","sender_name":"Dmitry","reply_to_id":102}
```

#### Markdown

```markdown
# Release planning

> Entire group · exported 2026-01-15T10:10:00.000Z

**Alex** · 2026-01-15 10:00
Morning! The #release is scheduled for 15:00. @maria please prepare the notes.

**Maria** · 2026-01-15 10:03
> Replying to #101
Thanks @alex. I'll add the notes to #planning.

**Alex** · 2026-01-15 10:04
Here is the agenda for the call.

**Dmitry** · 2026-01-15 10:07
> Replying to #102
16:00 works for me. See #release for the updated link.
```

Markdown renders sender, date and reply target. Use JSONL, TOON or SQLite when you also need `edited_at`.

#### TOON

```text
meta:
  group: Release planning
  scope: Entire group
  exported_at: "2026-01-15T10:10:00.000Z"
  format_version: 1
  message_count: 4
messages[4]{text,id,date,sender_id,sender_name,reply_to_id,edited_at}:
  "Morning! The #release is scheduled for 15:00. @maria please prepare the notes.",101,"2026-01-15T10:00:00.000Z","1001",Alex,null,null
  Thanks @alex. I'll add the notes to #planning.,102,"2026-01-15T10:03:00.000Z","1002",Maria,101,null
  Here is the agenda for the call.,103,"2026-01-15T10:04:00.000Z","1001",Alex,null,"2026-01-15T10:06:00.000Z"
  "16:00 works for me. See #release for the updated link.",104,"2026-01-15T10:07:00.000Z","1003",Dmitry,102,null
```

#### SQLite

The same four messages are stored in `messages`; `messages_fts` indexes `text` and `sender_name`.

```sql
SELECT m.id, m.sender_name, m.text
FROM messages m
JOIN messages_fts ON messages_fts.rowid = m.rowid
WHERE messages_fts MATCH 'release'
ORDER BY m.date;
```

| id | sender_name | text |
|---:|---|---|
| 101 | Alex | Morning! The #release is scheduled for 15:00. @maria please prepare the notes. |
| 104 | Dmitry | 16:00 works for me. See #release for the updated link. |

Replies are available through `reply_to_id`, for example `SELECT id, sender_name, text FROM messages WHERE reply_to_id = 101` returns message 102. With Nested or Both, `threads` groups the exported messages by `thread_root_id`, and `reply_to_exported` tells you whether the parent exists in this export.

#### Chunked output

With `Chunking: 150 tokens`, `Generic estimate` and overlap `1 message`, the same four messages become three chunks:

```text
release-planning-2026-01-15/
  manifest.json
  chunk-001.toon
  chunk-002.toon
  chunk-003.toon
```

`manifest.json` (trimmed):

```json
{
  "schema_version": 1,
  "status": "complete",
  "format": "toon",
  "threading": "flat",
  "chunking": {
    "enabled": true,
    "budget": 150,
    "effective_budget": 150,
    "token_profile": "generic",
    "tokenizer": "generic",
    "token_estimation": "approximate",
    "safety_margin": 0,
    "overlap_messages": 1
  },
  "totals": {
    "messages": 4,
    "tokens": 339,
    "chunks": 3,
    "overlap_messages": 2
  },
  "chunks": [
    {
      "index": 1,
      "file": "chunk-001.toon",
      "tokens": 116,
      "messages": 2,
      "new_messages": 2,
      "overlap_messages": 0,
      "first_message_id": 101,
      "last_message_id": 102,
      "oversized": false
    },
    {
      "index": 2,
      "file": "chunk-002.toon",
      "tokens": 110,
      "messages": 2,
      "new_messages": 1,
      "overlap_messages": 1,
      "overlap_message_ids": [102],
      "first_message_id": 102,
      "first_new_message_id": 103,
      "last_message_id": 103,
      "oversized": false
    },
    {
      "index": 3,
      "file": "chunk-003.toon",
      "tokens": 113,
      "messages": 2,
      "new_messages": 1,
      "overlap_messages": 1,
      "overlap_message_ids": [103],
      "first_message_id": 103,
      "first_new_message_id": 104,
      "last_message_id": 104,
      "oversized": false
    }
  ]
}
```

Chunk 2 starts with the overlap message 102 from chunk 1, then adds message 103:

```text
meta:
  group: Release planning
  scope: Entire group
  exported_at: "2026-01-15T10:10:00.000Z"
  format_version: 1
  message_count: 2
  chunk_index: 2
messages[2]{text,id,date,sender_id,sender_name,reply_to_id,edited_at}:
  Thanks @alex. I'll add the notes to #planning.,102,"2026-01-15T10:03:00.000Z","1002",Maria,101,null
  Here is the agenda for the call.,103,"2026-01-15T10:04:00.000Z","1001",Alex,null,"2026-01-15T10:06:00.000Z"
```

The `totals.tokens` includes chunk headers and repeated overlap messages, so it is higher than the single-file estimate.

By default only text and captions are exported. Messages without text are skipped, including media-only messages and service messages, and media files are not downloaded. With media enabled, a message that has only media is exported with empty text and the media columns. Service messages are still skipped. Text is preserved, including line breaks.
