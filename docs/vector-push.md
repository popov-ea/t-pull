# Vector push to Qdrant

> Part of [t-pull](../README.md). Related: [AI and RAG workflows](ai-rag.md), [Formats](formats.md), [Privacy](privacy.md), [Headless CLI](cli.md).

`push` turns an existing export into Qdrant points. It never reads Telegram, never opens the Telegram session or the state database, and is never part of the TUI export flow. No Telegram credentials are required.

```bash
t-pull-cli push --input ./release.jsonl --collection release --embeddings openai
t-pull-cli push --input ./release.sqlite --collection release --embeddings ollama
t-pull-cli push --input ./release.jsonl --collection release \
  --embeddings none --embeddings-file ./vectors.jsonl --chat-id -1001234567890
```

Input is one JSONL file or one SQLite export with a `messages` table. Chunk folders, TOON, Markdown, `.zst` files and preset datasets are rejected with exit 2. JSONL reads `<input>.meta.json` for `chat_id`, `chat_title` and `topic_id`; raw JSONL without a sidecar needs `--chat-id` (and optionally `--chat-title`). SQLite reads `export_meta.group_id`, `group` and `topic_id`. Rows without a message id and messages with empty text are skipped and counted; a SQLite export whose `id` column was not selected fails with `Export has no message ids; re-export with Message ID selected.` Media files are never opened; `media_path` and `media_type` are copied into the payload when the export has them.

There is one point per message and no token chunking. The embedding input is the exported `text` as-is, so long messages are sent to the provider unchanged and a provider context-length error is reported with the provider name and HTTP status. If the export was redacted, the redacted text is what gets embedded and hashed.

Point ids are deterministic: `sha256("<chat_id>:<message_id>")` formatted as a UUID. The payload contains `chat_id`, `chat_title`, `topic_id`, `message_id`, `date`, `sender_id`, `sender_name`, `reply_to_id`, `thread_root_id`, `text`, `content_hash`, `source_format`, `exported_at`, and `media_path`/`media_type` when present. API keys, provider options and request bodies are never included.

A rerun is idempotent by `(chat_id, message_id, content_hash)`: existing point payloads are retrieved in batches, unchanged content hashes are skipped without embedding or upserting, and only new or changed messages are embedded and upserted. By default, deletions are not detected: if a source message disappears from a later export, its old point remains in the collection. Re-run with `--recreate` to delete and rebuild the whole collection when removals matter.

`--sync` (boolean, opt-in, default off) removes stale Qdrant points in the current chat/topic scope that are no longer in the input export. Scope is a payload filter matching `chat_id` and `topic_id`; a missing topic matches `topic_id: null`. Points from other chats, other topics or null-topic scopes are untouched, and points created by older versions without `chat_id`/`topic_id` payload fields do not match the filter and are left untouched. Deletion happens only after all new or changed points are embedded and upserted successfully; a failure leaves stale points in place. With an empty input, `--sync` deletes all points in the input's chat/topic scope and reports status `complete` with `deleted: N` when points were removed, otherwise `nothing-to-push`. `--sync` cannot be combined with `--limit` or `--recreate` (exit 2).

| Provider | Default model | Default endpoint | Credential |
|---|---|---|---|
| `openai` | `text-embedding-3-small` | `https://api.openai.com/v1/embeddings` | `OPENAI_API_KEY` (required) |
| `ollama` | `nomic-embed-text` | `${OLLAMA_URL:-http://localhost:11434}/api/embed` | `OLLAMA_API_KEY` (optional) |
| `none` | — | `--embeddings-file` JSONL | none |

`--embedding-url` overrides the endpoint, `--embedding-model` overrides the model, and `--embedding-dimensions` sets the OpenAI `dimensions` request field. `none` reads one JSON object per line with `message_id` (or `id`) and a numeric `vector`; every message that needs embedding must have a vector, all vectors must have the same finite dimension. Provider requests time out after 30 seconds and retry 429/5xx responses with backoff.

Qdrant uses `--qdrant-url`, then `QDRANT_URL`, then `http://localhost:6333`; `QDRANT_API_KEY` is sent as the `api-key` header. The collection is created after the first successful embedding batch. If it already exists, its vector size must match this run (OpenAI dimensions or the BYO file dimension when known) or the command exits 2; `--recreate` deletes it first. Collection names may contain letters, digits, hyphens and underscores.

`--batch-size` is 1-256 (default 64); Qdrant retrieval uses batches of at most 256 ids and upserts at most 64 points per request. With `--sync`, stale points are found by scrolling pages of 256 and deleted in batches of 256; progress events include a `deleted` count and a `delete` phase, and the summary JSON has an additive `deleted` field that is always present (0 without `--sync`). `--limit` caps input messages for testing. `--quiet` suppresses human progress. With `--json-logs`, progress and errors are one JSON object per line on stderr and stdout contains exactly one summary object:

```json
{"status":"complete","collection":"release","scanned":1200,"messages":1198,"embedded":12,"skipped":1188,"upserted":12,"deleted":0,"dimension":1536,"provider":"openai","model":"text-embedding-3-small"}
```

`status` is `complete`, `unchanged` or `nothing-to-push`. Without `--sync`, a rerun with no changed messages is `unchanged`. With `--sync`, `status` is `unchanged` only when there are no changed messages and no deletions; otherwise it is `complete`, and the additive `deleted` field reports how many stale points were removed (0 without `--sync`). Push exit codes are 0 for success or nothing to do, 2 for configuration/input/collection-size errors, 5 for an embedding or Qdrant failure after processing started, and 1 for an unexpected crash.
