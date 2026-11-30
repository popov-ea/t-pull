# Limitations

> Part of [telegram-export](../README.md). Related: [Privacy](privacy.md), [Formats](formats.md), [Docker](docker.md).

- **Only accessible messages.** Deleted or inaccessible messages cannot be recovered. History visibility, group migrations, admin restrictions and Telegram API behavior can limit completeness. Private groups require membership; broadcast channels are not the target workflow, and public-channel export without login is not implemented.
- **Text and captions.** Messages without text are skipped unless media is enabled. Service messages are skipped. There is no OCR, transcription, summarization or image understanding.
- **No edit or deletion history.** Incremental exports skip messages whose content hash changed and report a warning; they do not store old versions. `push` does not delete points for source messages that disappeared.
- **Format limits.** No built-in HTML viewer, static site, CSV or Excel export. Markdown is the readable format; CSV is available through the example formatter plugin (CLI-only). Presets are single-file JSONL and cannot be chunked, resumed or incrementally extended. Plugin output is single-file text without chunking, zstd, resume or incremental mode.
- **Fast mode limits.** `--fast` is full-export, text-only and CLI/profile-only. Takeout may be unavailable for some accounts; parallel requests may hit account limits; there is no speed guarantee.
- **Push limits.** Qdrant is the only target in v1. There is one point per message, no token chunking, no deletion detection, and long messages are sent to the provider as-is. Chroma and sqlite-vec are not implemented.
- **Resume/incremental limits.** Resume is limited to uncompressed single-file JSONL and SQLite. Incremental is limited to single-file, uncompressed, non-chunked JSONL/TOON/Markdown/SQLite. Edited messages are skipped until edit history is implemented.
- **Runtime and platforms.** Node.js 20+ and native `better-sqlite3`; CI runs on Linux, development is on macOS, and Windows is not explicitly tested. Docker runs the CLI as non-root UID 10001; the TUI needs a TTY.
- **Large files and rate limits.** Zstandard compression reads the complete text file into memory; for very large exports, compress externally with the `zstd` CLI. Telegram FloodWait limits apply; fast mode exits 4 when it exhausts its retry budget.
- **Distribution and license.** The package is private; there is no npm publication, Homebrew formula, SEA binary or published GHCR image yet. The project is MIT licensed; see [License](../README.md#license).
