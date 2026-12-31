# t-pull

**Export Telegram group chats and forum topics to TOON, JSONL, Markdown or SQLite — for LLM, RAG, data analysis and archival workflows. Interactive TUI and scriptable CLI.**

`t-pull` is a local-first Telegram chat exporter. It signs in with your own Telegram account through MTProto, reads accessible group history directly from Telegram (no Telegram Desktop required), and writes structured message data for scripts, databases, LLM prompts and RAG pipelines. The interactive terminal app and the no-TTY `t-pull-cli` share one export engine, state database and resume data.

**Jump to:** [Quick start](#quick-start) · [Documentation](#documentation) · [AI and RAG](#ai-llm-and-rag-in-60-seconds) · [FAQ](#faq)

- **Three interfaces:** an interactive terminal UI for choosing a group, topic, date range and options, a scriptable CLI for cron jobs, servers and pipelines, and an MCP server for AI clients.
- **Structured output:** TOON (token-efficient default), JSONL, Markdown and SQLite; optional Zstandard compression.
- **Built for AI and RAG:** token-aware chunking with `manifest.json`, exact OpenAI tokenizers, approximate Claude/Gemini profiles, overlap, conversation threading and incremental exports.
- **MCP server for AI clients:** search an existing SQLite/JSONL/TOON/Markdown export, or start a Telegram export or Qdrant push as a background job from Claude Desktop, Cursor or any MCP client. Use `--read-only` for the old no-Telegram mode; by default formatter plugins are disabled and job paths are fenced (`--allow-plugins` and `--allow-arbitrary-paths` opt in).
- **Reliable long runs:** partial files, checkpointed state, and crash-safe resume for JSONL and SQLite.
- **Private by default:** exports stay on your machine; redaction and media downloads are opt-in. The separate `push` command sends data only to the embedding provider and Qdrant you configure.
- **Repeatable by design:** named profiles, JSON progress logs, stable exit codes, Docker support and an opt-in fast fetch mode.

| Area | What you get |
|---|---|
| **Telegram input** | Groups, supergroups and forum topics visible to your signed-in account; optional date range and message limit. |
| **Outputs** | TOON, JSONL, Markdown or SQLite; optional zstd; token-budgeted chunk folders with a manifest. |
| **Interfaces** | `t-pull` (interactive TUI), `t-pull-cli` (no-TTY CLI) and `t-pull-mcp` (stdio MCP server). |
| **AI / LLM / RAG** | Token profiles, chunk manifests, thread fields, deterministic extraction presets and Qdrant vector push. |
| **Reliability** | Partial outputs, state checkpoints, resume for JSONL/SQLite, incremental single-file exports. |
| **Privacy** | Local exports, optional best-effort redaction, opt-in media downloads, no telemetry. |
| **Automation** | Profiles, JSON logs, stable exit codes, cron-friendly CLI and Docker. |
| **Runtime** | Node.js 20+ with native `better-sqlite3`, or the Docker image. |
| **License** | MIT — see [License](#license). |

## Quick start

```bash
git clone https://github.com/popov-ea/t-pull.git
cd t-pull
npm ci
npm run build
npm start
```

The first run asks for a Telegram API ID and API hash from [my.telegram.org](https://my.telegram.org) and signs in through Telegram. The CLI reuses the saved session.

```bash
# List groups available to the account
node dist/headless.js list-chats

# Export a group to newline-delimited JSON
node dist/headless.js export \
  --chat "Release planning" \
  --output ./exports/release-planning.jsonl \
  --format jsonl

# Chunked TOON dataset for an LLM context window
node dist/headless.js export \
  --chat "Release planning" \
  --output ./exports/release-planning \
  --format toon \
  --max-tokens 8000 \
  --tokenizer o200k \
  --threading nested
```

With the npm script, put `--` before the command flags: `npm run cli -- export ...`. For Docker, see [Docker and distribution](docs/docker.md).

## Documentation

The README is the overview. The detailed guides live in [`docs/`](docs/):

| Guide | What it covers |
|---|---|
| [Installation and authentication](docs/install.md) | Requirements, setup, Telegram login, config and state files |
| [Headless CLI](docs/cli.md) | Commands, export flags, environment variables, exit codes, fast mode |
| [Interactive TUI](docs/tui.md) | Screens, keyboard, profile save/load, CLI-only features |
| [Profiles and automation](docs/profiles.md) | JSON profiles, schema, precedence, cron and recurring exports |
| [Formats and examples](docs/formats.md) | TOON/JSONL/Markdown/SQLite, metadata, sidecars, full examples |
| [Token-aware chunking](docs/chunking.md) | Budgets, tokenizer profiles, overlap, manifest |
| [Conversation threading](docs/threading.md) | Flat/Nested/Both, thread fields, SQLite `threads` view |
| [Incremental and resume](docs/incremental-resume.md) | New messages, partial files, crash-safe resume |
| [Structured presets](docs/presets.md) | QA, decisions, action items, rule overrides |
| [Formatter plugins](docs/plugins.md) | Public formatter API, CSV example, full-trust warning |
| [Vector push](docs/vector-push.md) | Qdrant, OpenAI/Ollama/BYO embeddings, idempotency |
| [Media downloads](docs/media.md) | Photos/documents, size and type filters, SQLite media table |
| [Privacy and redaction](docs/privacy.md) | Credentials/session, state DB, redaction, push data flow |
| [AI and RAG workflows](docs/ai-rag.md) | Chunked context, SQLite/push, presets, Python example |
| [MCP server](docs/mcp.md) | Read exports, start background Telegram exports and Qdrant pushes, client setup, tools/resources/prompts |
| [Docker and distribution](docs/docker.md) | Build/run/sign-in, non-root volumes, release status |
| [FAQ](docs/faq.md) | Full answers to export, LLM, privacy and format questions |
| [Limitations](docs/limitations.md) | Exact limits and non-goals |
| [Development and security](docs/development.md) | Tests, CI, contributing, vulnerability reporting |

## Who it is for

- **AI and LLM engineers** building RAG datasets, chat corpora, prompt contexts and evaluation sets from real conversations.
- **Data engineers and analysts** who need JSONL or SQLite rather than a browser-only export.
- **Researchers and community managers** archiving group discussions with searchable metadata.
- **Developers automating exports** with a CLI, named profiles, JSON logs, exit codes, cron and Docker.
- **Privacy-conscious users** who want the export to happen locally, with optional redaction and media controls.

**Not a good fit if** you need member scraping, bulk DMs, marketing automation, a real-time Telegram bot, a hosted cloud export service, or a one-click desktop backup with no API credentials. This project reads messages you can already access; it is not an OSINT or growth tool.

## Feature-to-use-case matrix

| User goal | Recommended workflow |
|---|---|
| Export messages for Python, pandas or a custom script | JSONL with the fields you need: `--format jsonl --fields all` |
| Feed chat history into an LLM context window | Token-chunked TOON or JSONL with `--max-tokens`, `--tokenizer` and optional `--chunk-overlap`; use `manifest.json` |
| Store and query exported history | SQLite: `--format sqlite`; use `messages`, `messages_fts` and `threads` |
| Read or share a transcript | Markdown: `--format markdown` |
| Build a vector index for RAG | SQLite or JSONL export, then `t-pull-cli push` to Qdrant with OpenAI, Ollama or BYO embeddings |
| Extract QA pairs, decisions or action items | `--preset qa`, `--preset decisions` or `--preset action-items` |
| Export only new messages after an initial run | `--incremental` on a single-file, uncompressed, non-chunked output |
| Resume an interrupted export | `--resume` for uncompressed single-file JSONL or SQLite |
| Export a date range or a forum topic | `--since`, `--until`, `--limit`, `--topic`; or the TUI Range/Topic screens |
| Best-effort anonymization before sharing | `--redact basic` or `strict`, plus `--redact-ids hash` or `placeholder` |
| Archive photos and documents | `--media photos` or `all` with `--media-types`, `--media-max-size` and `--media-dir` |
| Custom output format | A CLI-only formatter plugin through `--formatter`; see the CSV example |
| Export a very large text chat | CLI-only `--fast` for full text exports (takeout/parallel fetch; may hit account limits) |
| Run recurring exports from cron or Docker | Named profile + `--json-logs` + stable exit codes; mount the config volume in Docker |

## Supported formats

| Format | Best for | What it writes |
|---|---|---|
| **TOON** (default) | Structured LLM input | Compact tabular records with the same fields as JSONL, usually fewer tokens. See [toonformat.dev](https://toonformat.dev/). |
| **JSONL** | Pipelines and compatibility | One JSON object per line. Streamable and easy to re-process. Not a single JSON array. |
| **Markdown** | Reading and sharing | Readable transcript with bold senders, dates, message blocks and optional parent quotes. |
| **SQLite** | Search, RAG and analysis | One database with `messages`, a `messages_fts` full-text index and a `threads` view. Media adds a `media` table. |

Text formats can be compressed with **Zstandard**. SQLite is never compressed. Chunking turns TOON, JSONL or Markdown into a folder of chunks plus `manifest.json`; SQLite stays one database. A CLI-only formatter plugin can write a custom single-file text format. JSONL is one JSON object per line; convert it to a JSON array with `jq -s . file.jsonl`.

[Full format schemas and output examples →](docs/formats.md)

## How it works

```text
Telegram (MTProto, your account)
        │
        ▼
fetch messages → resolve threads → optional redaction → optional media
        │
        ▼
TOON / JSONL / Markdown / SQLite / chunked folder + manifest
```

- It connects with [teleproto](https://www.npmjs.com/package/teleproto), a maintained GramJS fork, using your API ID/hash and a saved Telegram session. Telegram Desktop and bot tokens are not used.
- Fetching is read-only. The exporter does not send, edit or delete Telegram messages.
- Token counting, chunking, threading, redaction, formatting and SQLite writes happen locally. There is no telemetry and no hosted service.
- The central state database records export metadata and content hashes, not message text. It powers resume, incremental matching and provenance.
- Telegram's own visibility rules and rate limits apply: only messages your account can read are available.

## How it compares

Telegram Desktop's built-in export is a good choice for a one-off, non-technical backup. This project is aimed at repeatable, structured and automated workflows.

| Capability | Telegram Desktop export | t-pull |
|---|---|---|
| Public group and supergroup history | Limited to messages you sent, even after joining, to reduce bulk scraping | Exports accessible public group and supergroup history through MTProto |
| Public broadcast channels | Limited the same way, even for channels you joined | Not listed by the group picker yet; see [Limitations](docs/limitations.md) |
| Interface | Desktop GUI | Interactive TUI + scriptable CLI |
| Telegram Desktop required | Yes | No; direct MTProto |
| Built-in output formats | HTML and JSON | TOON, JSONL, Markdown, SQLite; custom plugins |
| Automation | Manual export | CLI, profiles, JSON logs, exit codes, cron, Docker |
| Token-aware chunking + manifest | No | Yes, with exact/approximate tokenizer profiles |
| Resume and incremental exports | No | JSONL/SQLite resume; single-file incremental |
| Thread fields and SQLite FTS/threads view | No | Yes |
| Redaction | No | Best-effort basic/strict redaction and sender-ID modes |
| Media | Yes | Opt-in, resumable, size/type filtered |
| Presets, plugins, vector push | No | QA/decisions/action-items, formatter plugins, Qdrant push |

The desktop export is simpler when you only need a one-off file and do not want to create API credentials. This tool is for developers who need structured, repeatable or AI-ready data. The comparison reflects the desktop export options commonly available at the time of writing; Telegram may change them.

## AI, LLM and RAG in 60 seconds

The exporter prepares data; it does not call a chat model, summarize conversations or create embeddings during export. Token counting is local, and `push` is a separate command that calls only the embedding provider you choose.

```bash
# 1) Chunked dataset for direct LLM context
t-pull-cli export --chat "Product community" \
  --output ./exports/product-community --format toon --threading nested \
  --max-tokens 8000 --tokenizer o200k --chunk-overlap 1

# 2) SQLite source plus a Qdrant vector index
t-pull-cli export --chat "Product community" \
  --output ./exports/product-community.sqlite --format sqlite --threading nested
t-pull-cli push --input ./exports/product-community.sqlite \
  --collection product-community --embeddings openai
```

Use `--preset qa`, `--preset decisions` or `--preset action-items` for small deterministic JSONL datasets. Use local Ollama or `--embeddings none` when text must not leave your machine.

For Claude Desktop, Cursor or another MCP client, run `t-pull-mcp --export ./exports/product-community.sqlite` to search and read the existing export over stdio. Without `--read-only`, the same server can start background Telegram exports and Qdrant pushes, then switch the active export when the job completes.

[AI and RAG workflows →](docs/ai-rag.md) · [MCP server →](docs/mcp.md) · [Chunking →](docs/chunking.md) · [Presets →](docs/presets.md) · [Vector push →](docs/vector-push.md)

## Privacy and security

- Exports are written locally. The built-in code has no telemetry and no hosted service.
- The Telegram session is stored in `~/.config/t-pull/session` with mode `0600`; it grants account access. Treat it like a password.
- Redaction is best-effort: `--redact basic` replaces structured PII, `--redact strict` also replaces sender names/usernames seen in the export; `--redact-ids` changes sender IDs. Review the output before sharing.
- Media files are raw downloads; redaction does not apply to image or document contents. Protect the media directory.
- `push` sends exported text to the embedding provider you choose and vectors/payloads to Qdrant; formatter plugins run with full trust and can make their own network calls.
- MCP write mode can start exports and pushes with the saved Telegram session and write to disk. Use `--read-only` for untrusted clients or read-only workflows. By default write mode is fenced: formatter plugins are disabled (`--allow-plugins`) and `profiles`/`preset_rules`/`redactions` are confined to `~/.config/t-pull` (`--allow-arbitrary-paths`); `dry_run: true` previews a job's CLI argv without starting it.

[Privacy, redaction and data flow →](docs/privacy.md)

## Interactive TUI and headless CLI

| Interface | Start | Best for |
|---|---|---|
| **TUI** | `npm start` | Choosing a group, topic, range, format, privacy and media options interactively; saving profiles |
| **CLI** | `node dist/headless.js` | Cron, servers, pipelines, JSON logs, stable exit codes and Docker |

CLI-only in this version: custom formatter plugins, the `push` command and fast mode. TUI profiles for plugins and fast mode are blocked rather than silently ignored.

[TUI guide →](docs/tui.md) · [CLI reference →](docs/cli.md) · [Profiles →](docs/profiles.md)

## Requirements and installation

Node.js 20 or later, npm, a Telegram account that can read the target group, and an API ID/hash from [my.telegram.org](https://my.telegram.org). `better-sqlite3` is a native module; reinstall after switching Node versions.

```bash
npm ci
npm run build
```

The TUI starts with `npm start`; the CLI is `node dist/headless.js` or `npm run cli -- ...`. Docker is supported for the CLI.

[Installation, first run and authentication →](docs/install.md)

## Limitations

- Only messages your account can access; deleted or inaccessible messages cannot be recovered. Broadcast channels are not listed by the group picker, and public-channel export without login is not implemented.
- Text and captions only; messages without text are skipped unless media is enabled. No OCR, transcription or summarization.
- No edit or deletion history. Incremental exports skip edited messages with a warning; `push` does not delete points for removed source messages.
- No built-in HTML viewer, CSV or Excel export. Markdown is the readable format; CSV is available through the example formatter plugin.
- Resume is limited to uncompressed single-file JSONL and SQLite. Incremental is limited to single-file, uncompressed, non-chunked outputs. Presets and plugins cannot be chunked, resumed or incrementally extended.
- Fast mode is full-export, text-only and CLI/profile-only. Push supports Qdrant only, one point per message, and does not detect deletions. Chroma and sqlite-vec are not implemented.
- The package is private: no npm, Homebrew, SEA or published GHCR release yet.

[Full limitations →](docs/limitations.md)

## FAQ

**Do I need Telegram Desktop?** No. The exporter connects directly through MTProto using your API ID/hash and a saved session.

**Can I export Telegram messages to JSON?** Yes, as JSONL: one JSON object per line. Use `jq -s . file.jsonl` for a JSON array.

**Can I use it for LLMs and RAG?** Yes. Export token-chunked TOON/JSONL with a manifest, or SQLite/JSONL plus `push` to Qdrant. The exporter does not call an LLM.

**Can I export only new messages or resume?** Yes, with limits: `--incremental` for single-file, uncompressed, non-chunked outputs; `--resume` for uncompressed JSONL or SQLite.

**Does it upload my chat data?** Exports are local. The optional `push` command sends text to the embedding provider and Qdrant you configure; the core exporter has no telemetry.

[Full FAQ →](docs/faq.md)

## Contributing, security and license

Contributions are welcome. Run `npm ci && npm test` before opening a PR; use a feature branch and describe the behavior and checks. See [CONTRIBUTING.md](CONTRIBUTING.md) and [Development and security](docs/development.md).

Report vulnerabilities privately through GitHub Security Advisories. Never open a public issue with a session string, API hash, exported chat, redaction map or embedding/Qdrant key.

**License:** MIT — see [License](#license).

## License

MIT. See [LICENSE](LICENSE).

Copyright (c) 2026 t-pull contributors.

## Credits

Built with [teleproto](https://www.npmjs.com/package/teleproto) and [TOON](https://toonformat.dev/). Telegram is a trademark of its respective owner; this project is not affiliated with Telegram.
