# FAQ

> Part of [telegram-export](../README.md). Related: [CLI](cli.md), [Formats](formats.md), [AI and RAG](ai-rag.md), [Privacy](privacy.md).

## How do I export a Telegram group chat?

Install the project, run `npm start`, complete the Telegram setup, then choose the group and options in the TUI. For scripts, sign in once and run:

```bash
node dist/headless.js export --chat "Group name" --output ./group.jsonl --format jsonl
```

You need a Telegram account, an API ID and an API hash. You do not need Telegram Desktop.

## Do I need Telegram Desktop?

No. The exporter connects directly to Telegram through MTProto using [teleproto](https://www.npmjs.com/package/teleproto), your API ID/hash and a saved session. Telegram Desktop is only one alternative way to make a one-off export.

## Can I export Telegram messages to JSON?

Yes, as JSONL: one JSON object per line. Built-in formats are TOON, JSONL, Markdown and SQLite. Convert JSONL to a JSON array with `jq -s . file.jsonl`. A formatter plugin can produce custom JSON if you need a different shape.

## Can I export a private group or supergroup?

Yes, if your signed-in account can read the group's history. Membership, admin settings, hidden history and Telegram's visibility rules still apply. The tool does not bypass access controls.

## Can I export a specific forum topic?

Yes. In the TUI choose the topic on the Topic screen, or pass `--topic <id>` on the CLI. Topic `1` is General; the default is the entire group. Topic IDs above 1 are rejected for non-forum groups.

## Can I export only a date range or a limited number of messages?

Yes: `--since YYYY-MM-DD`, `--until YYYY-MM-DD` and `--limit N`. Dates are UTC and inclusive. The TUI has the same fields on the Range screen.

## Can I export only new messages after the first export?

Yes, with `--incremental` for a completed single-file output that is uncompressed and not chunked. JSONL, TOON, Markdown and SQLite are supported. The chat, settings and output path must match. If no completed base exists, export fully first.

## Can I resume an interrupted export?

Yes, with `--resume` for an uncompressed single-file JSONL or SQLite export. Chunked and Zstandard-compressed outputs cannot be resumed. The TUI offers Resume, Start over or Back on Review. See [Resume and partial files](incremental-resume.md#resume-and-partial-files).

## Can I use this with ChatGPT, Claude or Gemini?

Yes for preparing data. TOON/JSONL/Markdown chunks can be pasted or loaded into any chat model, and the tokenizer profiles cover OpenAI, Claude and Gemini budgets. The exporter does not call a chat model or generate summaries. The separate `push` command calls an embedding provider for vector search.

## Can I use Telegram messages in a RAG pipeline?

Yes. Export chunked TOON/JSONL with a manifest for direct context, or export SQLite/JSONL and use `telegram-export-cli push` to Qdrant with OpenAI, Ollama or BYO embeddings. Presets can extract QA pairs, decisions or action items. See [AI, LLM and RAG workflows](ai-rag.md).

## Can I automate Telegram exports?

Yes. Use `telegram-export-cli` with named profiles, `--json-logs`, stable exit codes and `--quiet`; run it from cron, systemd, CI or Docker. Sign in once interactively, then mount or reuse the config/session. See [Profiles and automation](profiles.md) and [Docker](docker.md).

## Does it upload my chat data to a server?

Exports are written locally, and the core exporter has no telemetry or hosted service. It talks to Telegram to fetch messages. Formatter plugins run arbitrary local code and can make their own network calls; review them before use. The optional `push` command sends message text to the embedding provider you choose and vectors/payloads to the Qdrant endpoint you choose. Use local Ollama or `--embeddings none` to keep embedding text local.

## Where are my Telegram credentials and session stored?

In `~/.config/telegram-export/` with directory mode `0700` and file mode `0600`. `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` override `credentials.json`. The session file grants account access; treat it like a password and sign out when you no longer need it. See [Privacy and data security](privacy.md).

## Can I redact or anonymize sensitive data?

Yes, best-effort: `--redact basic` replaces structured PII (email, phone, IBAN, card, token URLs); `--redact strict` also replaces sender names/usernames seen in the export and @mentions; `--redact-ids hash|placeholder` changes `sender_id`. It does not fetch the full member list, run NER, or redact image/document contents. Review the output before sharing.

## Can I download photos and documents?

Yes, opt-in: `--media photos` or `--media all`, with `--media-types`, `--media-max-size` and `--media-dir`. Downloads are resumable and deduplicated. SQLite gets a `media` table. Media content is not redacted; protect the media directory. See [Optional media downloads](media.md).

## Can I get HTML or CSV output?

There is no built-in HTML viewer or CSV writer. Markdown is the human-readable format; JSONL/SQLite/TOON are the data formats. `examples/formatters/csv.mjs` is a working CSV formatter plugin; load it with `--formatter`. An HTML viewer is not implemented.

## What formats are supported?

TOON (the default), JSONL, Markdown and SQLite, with optional Zstandard compression for text formats. Chunking produces a folder of TOON/JSONL/Markdown chunks plus `manifest.json`. A formatter plugin can add a custom single-file text format. JSONL is one JSON object per line, not a single JSON array. See [Supported formats](formats.md).

## Can I export a broadcast channel or public channel?

The supported targets are groups, supergroups and forum topics. Broadcast channels are not listed by the group picker, and public-channel export without login is not implemented. Use a tool designed for channel archives if you need that.

## Can I use it without writing code?

Yes. `npm start` launches the interactive TUI, where you choose the group, topic, range, format, privacy and media options and press Enter. The CLI is optional and is intended for automation, cron and pipelines.

## Does it work on Windows?

The project targets Node.js 20+ and uses native `better-sqlite3`. CI runs on Linux and development is on macOS; Windows is not explicitly tested in this repository. The Docker image provides a Linux runtime for the CLI. The TUI needs a real terminal.

## Is there a license?

MIT. See [LICENSE](../LICENSE) for the full text. You may use, modify and redistribute the project, including commercially, provided the copyright and permission notice are retained.
