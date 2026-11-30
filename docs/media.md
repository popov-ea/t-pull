# Media downloads

> Part of [telegram-export](../README.md). Related: [Formats](formats.md), [Privacy](privacy.md), [Headless CLI](cli.md).

Media downloading is optional and off by default. A text-only export started without `--media` is byte-identical to earlier versions, including the data rows and the chunk manifest. Media files are never downloaded when the mode is `none`.

- `--media photos` downloads photos and is a hard cap: it never downloads a document. `--media all` downloads photos and documents, filtered by `--media-types photo,video,audio,document`. Documents are classified from their Telegram attributes first (video, audio including voice) and otherwise as `document`; an unknown MIME type falls back to `.bin`.
- `--media-max-size` compares the declared Telegram file size before starting. A larger file is skipped with a warning and is not downloaded. If a message has text, the text still exports; a message whose only media was skipped is skipped as well.
- `--media-dir` defaults to `<output>.media`, a sibling of the output file or folder. Relative paths resolve against the current directory and `~` expands to the home directory. An explicit directory is validated before connecting to Telegram.
- File names are generated from the raw message id and a short hash of the file identity, plus a small extension derived from MIME or the original extension. The original filename is discarded and never written to a file name, log line or error; captions go through the normal redactor when redaction is enabled.
- Downloads are sequential and deduplicated by `(type, file id, access hash)`. The same file referenced by several messages is downloaded once, and each row points to the same relative path.
- A download writes `<name>.part`, continues from its size with a Telegram offset, appends and fsyncs, then links or renames it to the final name. If Telegram rejects the offset, the `.part` is restarted from zero once. An existing final file with the expected size is reused; a file with a different size is never overwritten.
- `<media-dir>/.media-index.json` maps each dedupe key to the relative path, size, MIME type and SHA-256. It is written atomically with mode `0600` at checkpoints and on success. A re-run reuses entries without re-hashing; a missing or stale entry falls back to hashing the existing final file. Media files are created with mode `0600`.
- A media download failure fails the export after it starts. The partial output and completed media files are kept, and a later run resumes the `.part` or reuses completed files. A skipped type or size is a warning, not a failure.
- Media provenance is recorded in the state database (`media_mode`, `media_files`, `media_bytes`), the `.meta.json` sidecar, SQLite `export_meta` and chunk manifests (`media_mode`, `media_dir`, `media_files`, `media_bytes`). Media settings participate in `hashSettings()` only when enabled, so historical hashes and resume/incremental matching for text-only exports are unchanged.

The TUI **Media** screen chooses None, Photos or All, the type toggles for All, and the declared-size limit (10 MB, 50 MB, 200 MB or 1 GB). It shows the effective directory and creates or checks it on Continue; the path is not edited there, but a profile can set `media_dir`. Review shows the plan, Running shows the downloaded file and byte counts, and Result repeats them with the directory used. A text-only export never touches the media directory.

## Media in output

When media is enabled, every record carries the media identity after the text, selected fields and thread fields. The five columns are always present in JSONL and TOON; they are `null` for a message without media.

| Field | Meaning |
|---|---|
| `media_type` | `photo`, `video`, `audio` or `document`. |
| `media_path` | Path relative to the output's parent, with POSIX separators, for example `weekly.jsonl.media/42-a1b2c3d4e5f6.jpg`. |
| `media_size` | Final file size in bytes. |
| `media_mime` | MIME type reported by Telegram (photos use `image/jpeg`). |
| `media_sha256` | SHA-256 of the final file. |

Markdown adds a line after the message text: `Attachment: photo · 1.2 MB · weekly.jsonl.media/42-….jpg`. When the message has no text, that line is the whole block. No emoji is added.

SQLite creates a `media` table only for media-enabled exports. The `messages` table, its indexes and the `threads` view are unchanged:

```sql
CREATE TABLE media (
  message_id INTEGER PRIMARY KEY,
  type TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT,
  sha256 TEXT
);
```

Rows use the raw Telegram message id and `INSERT OR REPLACE`. A deduplicated file referenced by several messages appears once in `media_path` but has one `media` row per message. SQLite `export_meta` gains `media_mode`, `media_dir`, `media_types`, `media_max_bytes`, `media_files` and `media_bytes` only when media is enabled.
