# Privacy and data security

> Part of [t-pull](../README.md). Related: [Installation and authentication](install.md), [Media](media.md), [Vector push](vector-push.md), [Security](development.md#security).

`t-pull` is designed for local exports. It has no telemetry, no hosted service and no account system. The built-in code uses only these network destinations:

1. Telegram's API, to fetch messages you can already access.
2. When you run `push`: the embedding endpoint you choose (OpenAI, a local or remote Ollama, or a BYO vector file) and the Qdrant endpoint you choose.
3. Nothing else.

Formatter plugins are arbitrary local code and can make their own network calls. Review a plugin before loading it; the exporter does not sandbox plugins.

## Credentials and session

The first run asks for an API ID and API hash from [my.telegram.org](https://my.telegram.org). They are stored in `~/.config/t-pull/credentials.json`; `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` override them. The Telegram session is stored in `~/.config/t-pull/session`.

The config directory is created with mode `0700`, and files with mode `0600`. **The session grants access to your Telegram account**; treat it like a password. Sign out from the TUI Account screen to delete the local session. Never commit credentials, session strings, profiles containing secrets, exported chats or redaction maps.

The MCP server in write mode reuses the saved credentials and session through `t-pull-cli` background jobs. It never returns credentials or the session to the MCP client, but the client can start exports, write files, download media and push to Qdrant. By default the write-mode surface is restricted: formatter plugins are disabled unless the server is started with `--allow-plugins`, and `profiles`, `preset_rules` and `redactions` must live in `~/.config/t-pull` unless it is started with `--allow-arbitrary-paths`; output, media and push input paths are rejected when they point into protected system locations. `start_export` and `start_push` accept `dry_run: true` to preview a job's exact CLI argv without starting it. Start MCP with `--read-only` when the client should not have that access; read-only mode does not contact Telegram, does not read credentials, the session or profiles, and does not start jobs. In write mode, job snapshots are persisted in the `mcp_jobs` table of the state database; they contain status, timestamps, progress, warnings, errors, result metadata and a SHA-256 hash of the CLI arguments (never raw arguments or message text), so job history survives server restarts.

The exporter is read-only toward Telegram: it does not send, edit or delete messages.

## What the state database stores

`~/.config/t-pull/state.sqlite` records export metadata, progress, statuses, settings hashes, profile/redaction/media/preset provenance, per-message content hashes and MCP job snapshots (`mcp_jobs`: state, timings, progress, warnings, errors, result metadata, child PID and an argv hash, never raw CLI arguments). It does not store message text. The `.meta.json` sidecar, chunk manifest and SQLite `export_meta` contain metadata, counts and checksums, not message text.

The redaction map is the exception: it intentionally contains the original values and is written with mode `0600`. Protect or delete it like the export itself.

## Redaction

Redaction is best-effort and always prints a warning: `Redaction is best-effort and may miss PII.` It is not a substitute for reviewing an export before sharing it. Two independent settings control it:

- `--redact none|basic|strict` cleans message text. `basic` replaces structured PII; `strict` also replaces sender names and usernames. The default is `none`.
- `--redact-ids none|hash|placeholder` changes only `sender_id`. `hash` uses a salted SHA-256 and writes `u_<16 hex>`; `placeholder` writes `<USER_n>`. Message ids, `reply_to_id`, `thread_root_id` and every resume or incremental checkpoint remain numeric and unchanged, so resume, incremental exports and threading are unaffected. The default is `none`.

`--redact-ids hash --redact none` redacts ids only. A redaction map is still created because it stores the id salt.

In the TUI, the **Privacy** screen sets both modes and shows the effective map path. Continuing creates or validates the map while still on that screen, so an unwritable or invalid path is reported before **Output** or the run starts. Profiles can preset the modes and the map path.

`basic` recognises:

- Email addresses (`<EMAIL_n>`).
- Phone numbers in E.164 form and locale-loose groups totalling 7–15 digits (`<PHONE_n>`). Dates such as `2026-01-15` and years are not treated as phones.
- IBANs with a valid mod-97 check (`<IBAN_n>`).
- Payment card numbers with 13–19 digits and a valid Luhn check (`<CARD_n>`).
- `http(s)` URLs containing token-like query parameters, userinfo, or (in `strict` mode only) `t.me` links (`<URL_n>`).

`strict` additionally replaces participant display names and usernames (`<PERSON_n>`). Names are collected from the messages being exported and from explicit map entries; the exporter does **not** fetch the full member list. A name first seen in a later message cannot retroactively redact text that was already written, and a mention of a person who never posts is not known. Treat strict mode as best-effort, not complete.

The map is a JSON file created and updated automatically. It contains the original values, which are PII, so it is written with mode `0600`; a newly created parent directory gets mode `0700`. The map is never logged, included in progress events, written to the state database or copied into an output. Protect or delete it like the export itself.

```json
{
  "schema_version": 1,
  "id_salt": "32 random hex characters when sender ids are hashed",
  "replacements": {
    "Alice Johnson": "<PERSON_1>",
    "alice@example.com": "<EMAIL_1>"
  }
}
```

Replacement keys are sorted for stable review. Placeholders are assigned in first-occurrence order and reused across runs, so a second export of the same chat keeps the same `<EMAIL_1>`, `<USER_2>` and so on. Keep the map together with the output: deleting it loses the assignments, and a later run may give the same placeholder to a different value. A flat top-level object without `schema_version`/`replacements` is also accepted as the replacement map. An invalid map, an unusable path or an unknown mode exits 2 before connecting to Telegram.

Redaction mode and id mode are part of the export settings identity: changing them makes an existing output a different export, so resume and incremental matching require the same values. A non-redacted export keeps its previous settings hash. The state database, `.meta.json` sidecar, SQLite `export_meta` and chunk manifest record the redaction mode, id mode and the hash of the map as loaded at the start of the run. The map may grow during the run; later additions are not covered by that recorded hash. None of those metadata stores contain raw replacement values. With `--json-logs`, the final summary includes `redaction: {mode, ids, map_hash}` when redaction is enabled.

## Media privacy

Media files are raw Telegram downloads. Redaction applies to captions and message text, not to image or document contents. The downloader generates safe file names from the message ID and a file-identity hash instead of the original filename, but the generated names still reveal the Telegram message ID and file type, and the media index records size and SHA-256. Treat the `.media` directory like the export.

## Vector push data flow

`push` sends the exported message text to the selected embedding provider. With OpenAI or a remote Ollama, that provider's data-handling terms apply; with local Ollama or `--embeddings none`, text can stay on your machine. The resulting vectors and Qdrant payloads include the message text and metadata and should be protected like the export. `push` does not detect deletions, so remove or rebuild the collection when source messages disappear.
