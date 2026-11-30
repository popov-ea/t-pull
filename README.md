# telegram-export

A Telegram group exporter with an interactive terminal app and a scriptable headless CLI. It exports text to TOON (default), JSONL, Markdown or SQLite, suitable for further processing with an LLM, and signs in with your own Telegram account through [teleproto](https://www.npmjs.com/package/teleproto), the maintained fork of GramJS.

`telegram-export` is the interactive TUI. `telegram-export-cli` is a no-TTY command-line interface that shares the same export engine, state database and resume data. Both are in English.

## Requirements

- Node.js 20 or later
- npm
- A Telegram account that can read the group you want to export
- An API ID and API hash from [my.telegram.org](https://my.telegram.org) under **API development tools**

## Install and start

```bash
npm install
npm run build
npm start
```

`npm start` runs `node dist/cli.js`. The TUI must run in a real terminal; it refuses to start when stdin or stdout is not a TTY.

`better-sqlite3` is a native module. If you switch Node versions, run `npm install` again so it matches the active Node version.

```bash
node dist/cli.js --help
node dist/cli.js --version

node dist/headless.js --help
node dist/headless.js --version
npm run cli -- export --chat "Release planning" --output ./release-planning.jsonl --format jsonl
```

### Distribution

This repository is not currently distributed as a package. `package.json` is `"private": true`, there is no npm publication, no Homebrew formula and no Node.js single executable application (SEA) artifact. The supported ways to run it are from a checkout with `npm ci && npm run build`, or from the Docker image built from this repository.

npm publishing, Homebrew and SEA are possible future options, but each would need an explicit release decision, a version bump and the relevant credentials or tooling. Publishing to npm would also require removing `"private": true`.

## Docker

The Docker image runs `telegram-export-cli`, the no-TTY headless CLI, as the non-root user `10001:10001`. The interactive TUI needs a real terminal, so use it on the host or in a one-off container started with `-it` (see [Signing in with Docker](#signing-in-with-docker)).

### Build the image

```bash
docker build -t telegram-export:local .
```

The build is multi-stage. The builder installs the native build toolchain only as a fallback for `better-sqlite3`, runs `npm ci` (which also runs `npm run build` through the `prepare` script), then removes development dependencies. The runtime stage copies only `package.json`, production `node_modules` and `dist` into `node:20-bookworm-slim`. `.dockerignore` keeps `.git`, tests, local exports, SQLite files and configuration out of the build context.

The image content size reported by `docker image inspect` is about 88 MB, below the 300 MB budget enforced by CI. Docker Desktop's image list can show a larger disk usage because it reports unpacked snapshot usage rather than compressed content size.

```bash
docker image inspect telegram-export:local --format '{{.Size}}'
docker run --rm telegram-export:local --version
docker run --rm telegram-export:local --help
```

### Run the headless CLI

The entry point is the headless CLI, so arguments after the image name go directly to `telegram-export-cli`:

```bash
docker run --rm telegram-export:local list-profiles --json
```

An export additionally needs credentials, a session and mounted volumes. Mount `/data` for output and a volume for the configuration, credentials, session, profiles and state database:

| Container path | Contents |
|---|---|
| `/data` | Recommended output directory (`--output /data/...`) and media directories. |
| `/home/telegram/.config/telegram-export` | `credentials.json`, `session`, `config.json`, `profiles.json`, redaction maps and `state.sqlite`. |

```bash
mkdir -p exports
sudo chown -R 10001:10001 exports   # Linux bind mounts; skip if Docker Desktop handles it

docker run --rm \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -v "$PWD/exports:/data" \
  -v telegram-export-config:/home/telegram/.config/telegram-export \
  telegram-export:local \
  export --chat "-1001234567890" --output /data/chat.jsonl --format jsonl
```

`-e TELEGRAM_API_ID -e TELEGRAM_API_HASH` passes the values from your shell without writing them into the image or the compose file. The image also sets `HOME=/home/telegram` and `TELEGRAM_EXPORT_STATE_DB=/home/telegram/.config/telegram-export/state.sqlite`, so that state database lives in the config volume. Set `TELEGRAM_EXPORT_STATE_DB` explicitly if you want it elsewhere.

Profiles work the same way. Put `profiles.json` on a mounted path and point the CLI at it:

```bash
docker run --rm \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -e TELEGRAM_EXPORT_PROFILES=/data/profiles.json \
  -v "$PWD/exports:/data" \
  -v "$PWD/profiles.json:/data/profiles.json:ro" \
  -v telegram-export-config:/home/telegram/.config/telegram-export \
  telegram-export:local \
  export --profile weekly-rag --output /data/weekly.jsonl
```

An export needs Telegram credentials and a signed-in session; the image contains neither. A container without credentials exits with code 2 and a configuration error before contacting Telegram. A container with credentials but no session exits with code 3 and asks you to sign in once.

### Signing in with Docker

The sign-in flow is interactive. The easiest approach is to sign in once in a one-off container that uses the same named configuration volume as later headless runs:

```bash
docker run --rm -it \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -v telegram-export-config:/home/telegram/.config/telegram-export \
  --entrypoint node telegram-export:local /app/dist/cli.js
```

The TUI requires a TTY, so `-it` is mandatory. When it finishes, run exports with the same `-v telegram-export-config:/home/telegram/.config/telegram-export` mount; the session and credentials are already there.

If you prefer to sign in with the host TUI (`npm start`), bind-mount the host configuration directory instead:

```bash
docker run --rm -it \
  --user "$(id -u):$(id -g)" \
  -v "$HOME/.config/telegram-export:/home/telegram/.config/telegram-export" \
  --entrypoint node telegram-export:local /app/dist/cli.js
```

Use the same `--user` and mount for later headless runs. Config files are mode `0600`, so the container process must run as the UID that owns them; a UID mismatch is a permission error. The container's default UID is 10001, which is why a named config volume is less fuss. Never loosen the files to world-readable and never run the container as root.

### Non-root and volumes

The image declares `USER 10001:10001` and `VOLUME ["/data", "/home/telegram/.config/telegram-export"]`. New named volumes inherit writable ownership from the image. Bind-mounted host directories keep their host ownership, so UID 10001 must be able to write them:

```bash
mkdir -p exports
sudo chown -R 10001:10001 exports
```

On Docker Desktop for macOS and Windows, file sharing usually makes this unnecessary. On Linux, either chown the directory or use a named volume for `/data` as well. Running as root with `--user root` hides permission problems and is not supported.

### Docker Compose example

`docker-compose.example.yml` shows the image, the explicit non-root user, `./exports:/data`, the `telegram-export-config` named volume, credential placeholders and a `list-chats` command:

```bash
cp docker-compose.example.yml docker-compose.yml
export TELEGRAM_API_ID=...
export TELEGRAM_API_HASH=...
docker compose run --rm telegram-export list-chats
docker compose run --rm telegram-export export --chat "-1001234567890" --output /data/chat.jsonl --format jsonl
```

The compose file passes `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` through from your environment when they are set and leaves them unset otherwise, so `credentials.json` in the config volume still works. Credentials are never baked into the image or the compose file. Keep the config volume private: it contains the session, which grants account access.

### CI and releases

`.github/workflows/ci.yml` runs `npm ci`, `npm test`, builds the image with Buildx, checks `--version` and `--help`, asserts that the container runs as UID 10001, and fails if the image size reaches 300 MB.

`.github/workflows/release.yml` runs on `v*` tags and publishes a multi-arch image (`linux/amd64`, `linux/arm64`) to GHCR as `ghcr.io/<owner>/<repo>` with the tag and `latest`. It uses `GITHUB_TOKEN` and does not publish to npm.

## First run

1. **Setup** asks for the API ID and API hash. They are stored in `~/.config/telegram-export/credentials.json` with user-only permissions. If you prefer environment variables, set both `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`; they take precedence and the setup screen is skipped. Unset both to enter credentials in the app instead.
2. **Sign in** asks for your phone number in international format, the login code Telegram sends, and your two-step verification password if the account uses one. The password is never stored.
3. The reusable session is stored in `~/.config/telegram-export/session`. **It grants account access**, so protect it like a password. Use **Account → s** to sign out; the local session is deleted. If Telegram rejects the stored API credentials, press `c` on the sign-in screen while an error is shown to erase them and enter new values.

All files live in `~/.config/telegram-export/`:

| File | Contents |
|---|---|
| `credentials.json` | API ID and API hash |
| `session` | Telegram session string |
| `config.json` | Last output directory, selected metadata fields, format and threading mode |
| `profiles.json` | Optional named export defaults shared by the TUI and CLI |
| `state.sqlite` | Central export history and exported-message state (schema version 6) |

The directory is created with mode `0700`, and the files with mode `0600`. Set `TELEGRAM_EXPORT_STATE_DB` to use a different path for the state database. Existing state databases are migrated in place when opened: schema version 1 adds the incremental columns as version 2, profile provenance as version 3, redaction provenance as version 4, media provenance as version 5, and preset provenance as version 6. Existing rows are preserved; media columns default to `none`/`0` and preset columns default to `'none'`/`NULL`. A redaction map is also stored here by default and contains original values, so it is always written with mode `0600`.

## Exporting

The flow is:

```
Home → Group → Topic (forums only) → Preset → Fields → Range → Format → Threading → Chunking → Privacy → Output → Media → Mode → Review → Running → Result
```

Choosing a preset on the **Preset** screen skips Fields, Format, Threading, Chunking and Mode, so that run goes Preset → Range → Privacy → Output → Media → Review.

- **Group** lists groups and supergroups, including archived ones. Type to filter by title, username, or ID.
- **Topic** appears for groups with topics enabled. Choose a topic or **Entire group**. The General topic is listed as a normal topic.
- **Preset** chooses None, QA pairs, Decisions or Action items. None keeps the normal export. A preset replaces the transcript with a single JSONL dataset: a header line with a system prompt, then one item per extraction. The screen shows the effective rules path and a note that the cues can be overridden in that JSON file; the path is not edited there. Compression can be None or Zstandard. Presets force all six fields, JSONL and nested threading, ignore Fields, Format and Threading, and cannot be chunked, resumed or extended incrementally. Range, Privacy, Output and Media still apply. The output path must end with `.jsonl` (or `.jsonl.zst` with Zstandard).
- **Fields** selects the metadata to include. `text` is always exported. Presets skip this screen and always use all six fields.
- **Range** optionally sets a `since` date, an `until` date, and a maximum message count. Dates are UTC and inclusive. Leave a field empty for no restriction.
- **Format** chooses TOON (default), JSONL, Markdown or SQLite. Each option shows what it is best for. Use Space on the Compression row to enable Zstandard. Presets skip this screen and force JSONL; compression is chosen on the Preset screen.
- **Threading** chooses Flat (current behavior), Nested or Both. Nested/Both add automatic thread fields to structured formats and quote immediate parents in Markdown.
- **Chunking** optionally splits text exports under a token budget, repeats the last N messages for context, and writes a manifest for RAG.
- **Privacy** optionally redacts message text and sender IDs. Text modes are None, Basic (best-effort email, phone, IBAN, card numbers and token-bearing URLs) and Strict (also display names and usernames of senders seen in the export, and @mentions). Sender ID modes are None, Hash (a stable salted hash) and Placeholder (`<USER_n>`). The screen shows the effective map path and creates or updates the map with mode `0600` before you continue, because the map contains the original values. It also warns that redaction is best-effort. The path is not edited here; a profile can preset it along with both modes.
- **Output** sets the file or folder path; the extension follows the selected format. `~` expands to your home directory, and missing folders are created. If the path already exists, the app asks before replacing it.
- **Media** chooses None, Photos or All. Photos downloads photos only; All enables the Photo, Video, Audio and Document toggles, and at least one type stays selected. When media is on, the maximum declared file size cycles through 10 MB, 50 MB, 200 MB and 1 GB. The screen shows the effective directory and creates or validates it when you continue, so an unusable path fails before Mode or Review. The default is the sibling `<output>.media`; the path is not edited here, but a profile can preset it along with the mode, types and size.
- **Mode** chooses Full export or Incremental append. Incremental append requires an uncompressed single-file output with chunking off and a completed export with the same chat, settings and path. Edited messages are skipped until edit history exists.
- **Review** shows the full configuration, including the mode. Nothing is written until you press Enter. Press `s` to save the current settings as a named profile.
- **Running** shows progress and can be cancelled with Esc or Ctrl+C.

**Home → Profiles** loads saved settings. Applying a profile fills fields, format, compression, threading, chunking, a structured preset and its rules path, redaction (text mode, sender ID mode and map path), media downloads, range, overwrite and mode, then starts the export flow at **Group**. The profile chat is used as the initial group search, and the output path plus forum topic are applied only when you choose the group that matches that chat. Otherwise the normal suggested output is used and the topic is not preselected. Profiles are stored in `~/.config/telegram-export/profiles.json` by default (or `TELEGRAM_EXPORT_PROFILES`), and the CLI can use the same file with `--profile`.

Saving from Review writes or replaces the named profile. Saving an existing name updates it in place and the Review screen says `Updated profile <name>.`; a new name says `Saved profile <name>.` The TUI never deletes profiles; edit the JSON file to remove one. A profile can select a structured extraction preset: the Profiles screen shows its name, applying it opens the Preset screen with that selection, and saving from Review writes `preset` plus a custom `preset_rules` path when one is set.

## Headless CLI

`telegram-export-cli` runs without a TTY and is intended for scripts, cron jobs and servers. It never prompts for a phone number or code: sign in once with `telegram-export`, then reuse the saved session and credentials.

```bash
telegram-export-cli export --chat <id|@username|title> --output <path> [options]
telegram-export-cli export --profile <name> [--profiles <path>] [options]
telegram-export-cli push --input <path> --collection <name> --embeddings <provider> [options]
telegram-export-cli list-chats [--json]
telegram-export-cli list-profiles [--json] [--profiles <path>]
telegram-export-cli --help
telegram-export-cli --version
```

With the npm script, put `--` before the command flags:

```bash
npm run cli -- export --chat "Release planning" --output ./release-planning.jsonl --format jsonl
npm run cli -- push --input ./release-planning.jsonl --collection release --embeddings openai
npm run cli -- list-chats --json
```

`--chat` accepts an exact Telegram group id (including negative ids such as `-1001234567890`), an `@username`, or a group title. Resolution tries an exact id, then an exact `@username`, then an exact title, then a unique case-insensitive title match. A missing or ambiguous query exits with code 2 and prints the candidates.

`list-chats --json` prints the array on stdout. Without `--json`, the human-readable table goes to stderr, keeping stdout reserved for machine-readable output.

`list-profiles --json` prints `[{name, chat, output, format, mode, fast, redaction, redact_ids, media, media_types, media_max_size, media_dir, preset, preset_rules, formatter, hash}]` on stdout; `mode` is `full`, `incremental` or `resume`, `fast` is a boolean, `redaction` is `none`, `basic` or `strict`, and `formatter` is the plugin module or `null`. Without `--json`, the table goes to stderr. A missing profiles file is an empty list with exit code 0; a malformed file exits 2.

### Export options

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
| `--redactions <path>` | Redaction map path. Auto-created with mode `0600`. Defaults to `TELEGRAM_EXPORT_REDACTIONS` or `~/.config/telegram-export/redactions.json`. Allowed without a redaction mode, but then unused. |
| `--media <mode>` | `none`, `photos` or `all`. Default `none`. `photos` downloads photos only; `all` downloads photos and documents filtered by `--media-types`. |
| `--media-types <list>` | Comma-separated subset of `photo`, `video`, `audio`, `document`. Defaults to `photo` in photos mode and all four in all mode. Documents are classified by Telegram attributes and MIME: video, audio (including voice), or document. |
| `--media-max-size <bytes>` | Skip media whose declared size is larger. Positive whole number of bytes. Default `52428800` (50 MiB). |
| `--media-dir <path>` | Media directory. Defaults to `<output>.media` next to the output file or folder. Relative paths resolve against the current directory and `~` expands to your home directory. |
| `--profile <name>` | Apply defaults from a named profile. Flags and environment variables override profile values. |
| `--profiles <path>` | Profiles file path. Requires `--profile` for `export`. Defaults to `TELEGRAM_EXPORT_PROFILES` or `~/.config/telegram-export/profiles.json`. |
| `--preset <name>` | `none`, `qa`, `decisions` or `action-items`. Replaces the normal export with a deterministic JSONL dataset: a header line with the system prompt, then one item per extraction. Forces JSONL, all fields and nested threading; chunking, resume and incremental are rejected. |
| `--preset-rules <path>` | Preset rules override JSON. A missing file uses the built-in English/Russian cues. Defaults to `TELEGRAM_EXPORT_PRESET_RULES` or `~/.config/telegram-export/presets.json`. |
| `--formatter <module>` | Custom formatter plugin module: package name, relative path or absolute path. The plugin defines the output format. CLI-only; the TUI cannot apply plugin profiles. See [Formatter plugins](#formatter-plugins). |
| `--formatter-options <json>` | JSON options passed to the plugin's `create()` function. May contain secrets: the exporter stores only a canonical SHA-256 hash. |

Defaults come from the selected profile, then the config file written by the TUI, then built-in defaults. The precedence is flags, then environment variables, then the profile, then the config file, then built-in defaults. The TUI reads profiles for Home → Profiles and writes them from Review with `s`, using the same file as `--profile`.

### Profiles

Profiles are reusable JSON defaults, useful for cron jobs and RAG pipelines. The default file is `~/.config/telegram-export/profiles.json`; override it with `TELEGRAM_EXPORT_PROFILES` or `--profiles <path>`. Profiles are JSON only. The repository ships `schema/profiles.schema.json` (Draft 2020-12) for editors; runtime validation is built in and does not need a schema library.

```json
{
  "$schema": "./profiles.schema.json",
  "schema_version": 1,
  "profiles": {
    "weekly-rag": {
      "chat": "-1001234567890",
      "output": "./exports/weekly.jsonl",
      "format": "jsonl",
      "fields": ["id", "date", "sender_id", "sender_name", "reply_to_id", "edited_at"],
      "chunking": false,
      "tokenizer": "o200k",
      "safety_margin": 0,
      "chunk_overlap": 0,
      "incremental": true,
      "resume": false,
      "quiet": true,
      "json_logs": false,
      "redact": "strict",
      "redact_ids": "hash",
      "redactions": "~/.config/telegram-export/redactions.json",
      "media": "photos",
      "media_types": ["photo"],
      "media_max_size": 52428800,
      "media_dir": "./exports/weekly.media"
    }
  }
}
```

```bash
telegram-export-cli export --profile weekly-rag
telegram-export-cli export --profile weekly-rag --format markdown --overwrite
telegram-export-cli list-profiles --json
```

Profiles saved from Review use the same JSON format. They include the selected group id as `chat`, the resolved output path, format, fields, compression, threading, the forum `topic` when one is selected, range values, chunking and tokenizer settings, `incremental` when the run mode is Incremental append, `preset` (and a custom `preset_rules`) when a preset is selected, and `redact`/`redact_ids`/`redactions` when redaction is enabled. `overwrite` is written only for full exports. A preset profile is saved with JSONL, all six fields, nested threading and chunking off, matching the forced settings. The TUI applies the settings and uses the profile chat as the initial group filter; the profile output and forum topic are used only after you select a group that matches the chat by id, `@username` (case-insensitive, leading `@` optional) or title (case-insensitive).

- `chat` and `output` are optional. `output` follows the same rules as `--output`: relative paths resolve against the current directory and `~` expands to your home directory. `--chat` is still required when neither the profile nor the flag provides one.
- `fields` accepts `"all"` or a duplicate-free array of the six metadata fields. Export resolution applies the canonical field order.
- `max_tokens` must be at least 128 and implies chunking. `chunking: true` without `max_tokens` uses the configured budget; `chunking: false` with `max_tokens` is rejected. `--no-chunk` disables chunking even when the profile enables it.
- `incremental` and `resume` are mutually exclusive. With no explicit `--incremental`, `--resume` or `--restart` flag, the profile selects the run mode. `--restart` starts a full export and overrides either profile mode.
- `fast` selects the opt-in fast fetch strategy for that profile. It cannot be combined with `resume`, `incremental` or `media` other than `none`; the CLI rejects those combinations with exit code 2 before connecting. Fast mode changes only how messages are fetched and is not part of `hashSettings()`, but it is part of the profile provenance hash. The TUI blocks fast profiles with a CLI-only notice and has no toggle.
- `quiet`, `json_logs`, `overwrite` and `chunking` are defaults; the matching flags can still enable them.
- `redact`, `redact_ids` and `redactions` mirror the flags. A profile that enables redaction creates or validates its map before connecting to Telegram. `redact_ids` may be set without `redact` for ids-only profiles. The redaction values are part of the profile hash, so changing them changes the profile provenance.
- `media`, `media_types`, `media_max_size` and `media_dir` mirror the media flags. `media_types` must be a non-empty duplicate-free array. An explicit `media_dir` is validated before connecting to Telegram. TUI profiles saved from Review include these keys only when media is enabled; the Media screen applies them and never edits an explicit `media_dir`.
- `preset` (`none`, `qa`, `decisions` or `action-items`) and `preset_rules` select a structured extraction preset and its rules file. A preset profile cannot set a non-JSONL `format`, `chunking`/`max_tokens`, `incremental` or `resume`. Applying one in the TUI sets the Preset screen selection and skips Fields, Format, Threading, Chunking and Mode. The screen loads and validates `preset_rules` (or the default path) before continuing.
- `formatter` is `{ "module": "...", "options": { ... } }` and selects a formatter plugin. A formatter profile cannot set `format`, `compression: zstd`, `chunking`/`max_tokens`, `incremental`, `resume` or `preset`; plugin exports force `format: plugin`, all fields, nested threading, compression none and chunking off. Options may contain secrets and are never printed or persisted: only a canonical SHA-256 hash is stored, and `list-profiles` shows the module only. Plugin profiles are CLI-only in the TUI: the Profiles screen shows the module and blocks applying them instead of running local code.
- Unknown keys, wrong types, unsupported `schema_version` values and invalid enums, dates or ranges fail with exit code 2 before connecting to Telegram. Errors name the exact field, for example `profiles.weekly-rag.format`.
- The profile is resolved before the config file: flags override environment variables, environment variables override the profile, the profile overrides `config.json`, then built-in defaults apply.
- A profile is provenance, not export identity. `hashSettings()` and resume/incremental matching are unchanged, so a profile and the equivalent flags produce the same data. The SHA-256 profile hash is stored in the state database, the `.meta.json` sidecar, SQLite `export_meta` and the chunk manifest, never in data rows. It covers the canonical profile object and its name, ignores `$schema` and the file path, is stable across object key order, and keeps array order as written.

### Structured presets

`--preset qa|decisions|action-items` replaces the regular transcript with a small, deterministic JSONL dataset meant for LLM prompts and RAG pipelines. Extraction is heuristic and offline: there are no LLM or network calls. The first line is a header object, every following line is one extracted item with its source message IDs.

```bash
telegram-export-cli export --chat -1001234567890 --output ./qa.jsonl --preset qa
telegram-export-cli export --chat "Release planning" --output ./decisions.jsonl --preset decisions --redact strict
telegram-export-cli export --preset action-items --chat -1001234567890 --compression zstd
```

```json
{"type":"header","schema_version":1,"preset":"qa","system_prompt":"You are given question-answer pairs extracted from a Telegram group. Use them to answer questions accurately and cite the source message IDs.","generated_at":"2026-01-15T10:00:00.000Z","rules_hash":"…","rules":{"schemaVersion":1,"qa":{"questionCues":["\\?\\s*$"],"maxGapMessages":2,"requireQuestionMark":true},"decisions":{…},"action-items":{…}},"source":{"chat_id":"-1001234567890","chat_title":"Release planning","topic_id":null},"options":{"format":"jsonl","compression":"none","fields":["id","date","sender_id","sender_name","reply_to_id","edited_at"],"threading":"nested","chunking":false,"range":{"since":null,"until":null,"limit":null},"redaction":null,"media":null}}
{"type":"qa","preset":"qa","question":"What is the release plan?","answer":"We release Friday.","question_id":1,"answer_id":2,"question_date":"2026-01-15T10:01:00.000Z","answer_date":"2026-01-15T10:02:00.000Z","question_sender":"Alex","answer_sender":"Maria","thread_root_id":1}
```

A preset always forces `format: jsonl`, all six fields and `threading: nested`, because the extractor needs ids, dates, senders and thread roots. Compression `none` and `zstd` are allowed; `--format` with a non-JSONL value, chunking (`--max-tokens` or an enabled profile/config), `--incremental` and `--resume` are rejected with exit code 2 before connecting. The output path must end with `.jsonl` (or `.jsonl.zst` for zstd); the default path uses the JSONL extension. `--restart` discards an unfinished preset partial, and `--overwrite` replaces an existing final file.

In the TUI, the **Preset** screen appears after Group and Topic. Choosing None keeps the normal export; choosing QA pairs, Decisions or Action items sets compression and validates the effective rules file before continuing to Range. The run then skips Fields, Format, Threading, Chunking and Mode. Review shows the preset name, the fixed all-fields/nested/unchunked settings and one JSONL dataset, and the output path must end with `.jsonl` or `.jsonl.zst`. A profile can select the preset and a custom rules path.

Presets are single-file only in this version: chunking is not implemented for them. A preset partial is never resumed; start a new export with `--restart` or discard it in the TUI.

Heuristics:

- `qa` pairs a question with a direct reply to it, or with the next non-question message within `maxGapMessages` (2 by default). Questions that are never answered are skipped, and questions are never paired with questions.
- `decisions` emits one item per message matching the first decision cue. The item carries up to `contextBefore` (2) preceding and `contextAfter` (1) following messages. English and Russian cues are built in (`decided`, `agreed`, `approved`, `we will`, `final`, `consensus`, `решили`, `договорились`, `согласовали`, `утвердили`, `принято`, `итог`, …).
- `action-items` emits one item per matching message with `contextBefore` (1) and `contextAfter` (0), and extracts an optional assignee from `@mention`, `assign to X`, `X, please` and Russian equivalents (`поручаю`, `назначить`, `X, пожалуйста`, …).

All matching is deterministic, in source message order; decision and action items are deduplicated by source message id. Redaction runs before extraction: item text and sender fields contain the redacted values, never raw ones, and logs and errors never include message text. QA items carry `question_media`/`answer_media`, and decision/action items carry `media` when the source message has an attachment and media downloading is enabled; the normal media flow is the only one used.

Preset rules can be overridden with a JSON file. Missing files use the defaults; provided keys override, and cue arrays replace the whole array. Unknown keys, invalid regular expressions, negative or non-integer windows and a wrong `schema_version` are configuration errors.

```json
{
  "schema_version": 1,
  "presets": {
    "qa": {
      "question_cues": ["\\?\\s*$", "\\bвопрос\\b"],
      "max_gap_messages": 2,
      "require_question_mark": true
    },
    "decisions": {
      "cues": ["\\bdecided\\b", "решили"],
      "context_before": 2,
      "context_after": 1
    },
    "action-items": {
      "cues": ["\\bplease\\b", "нужно"],
      "context_before": 1,
      "context_after": 0,
      "assignee_cues": ["@[\\p{L}\\p{N}_]{2,}", "assign(?:ed)?\\s+to\\s+([\\p{L}][\\p{L}\\p{N}_.-]*)"]
    }
  }
}
```

The resolved path is `--preset-rules`, then `TELEGRAM_EXPORT_PRESET_RULES`, then `~/.config/telegram-export/presets.json`. The effective rules are written into the header and covered by `rules_hash`; `hashSettings()` includes the preset name and rules hash only when a preset is selected, so historical hashes and non-preset outputs are unchanged. State rows store `preset` and `preset_rules_hash`, and the sidecar adds `preset: {name, rules_hash}` and `preset_schema_version: 1` only for preset runs.

### Formatter plugins

Formatter plugins are an explicit, opt-in extension point for custom output formats. They are **CLI-only in this version**: the TUI never loads or executes plugin code, and a profile with `formatter` is shown in Profiles but cannot be applied there. Plugin profiles work with `telegram-export-cli export --profile <name>` and with the equivalent flags.

> **Full trust.** A formatter plugin is arbitrary local code. It runs inside the exporter process with the same permissions as your user, can read the messages being exported and can access anything else your process can. Only install or reference plugins you would run yourself. The exporter does not sandbox plugins.

#### Public contract

The documented API is the `telegram-export/formatter` subpath of this package:

```ts
import {
  defineFormatter,
  type FormatterContextV1,
  type FormatterInstanceV1,
  type NormalizedMessage,
} from "telegram-export/formatter";

export const apiVersion = 1;
export const name = "csv";

export function create(context: FormatterContextV1): FormatterInstanceV1 {
  return {
    async init() {
      await context.write("id,date,text\n");
    },
    async onBatch(messages: NormalizedMessage[]) {
      for (const message of messages) {
        await context.write(`${message.id},${message.date},${JSON.stringify(message.text)}\n`);
      }
    },
    async finalize() {},
  };
}

export default defineFormatter({ apiVersion, name, create });
```

A plugin module may use named exports (`apiVersion`, `name`, `create`) or a default export object with the same fields. `apiVersion` must be `1`; a mismatch fails with exit code 2 and names the expected and actual version. `create(context, options)` is called once per export and must return an object with `onBatch` and `finalize`; `init` and `abort` are optional.

- `NormalizedMessage` is plain data: `{ id, date, text, senderId?, senderName?, replyToId?, replyToExported?, threadRootId?, editedAt?, media? }`. Redaction, media downloading and threading run before it is built, so `text`, sender fields and thread fields already contain the exported values. Message ids stay numeric even when sender ids are redacted.
- `FormatterContextV1` provides `write(text)` and `countTokens(text)`. Writes append to a partial file; the exporter renames it into place only after `finalize()` resolves. `outputPath` is the partial path and `finalPath` is the final path. Token and byte counts from writes are reported like built-in formats.
- The plugin receives all six fields with nested threading, `format: "plugin"`, `compression: "none"` and chunking off. Media entries carry the downloaded `path`, `size`, `mime` and `sha256`. Redaction exposes only `mode` and `ids`, never the replacement map.
- The interface is TypeScript-friendly but plain ESM at runtime. The package is currently private: reference the built output with `npm run build` from a checkout, or point at an installed/checked-out copy of `dist/public/formatter.js`. `examples/formatters/csv.mjs` is a complete reference implementation.

```bash
npm run build
telegram-export-cli export \
  --chat -1001234567890 \
  --output ./messages.csv \
  --formatter ./examples/formatters/csv.mjs \
  --formatter-options '{"separator":";","columns":["id","date","sender_name","text"]}'
```

Options are plugin-defined JSON. They may contain API keys or other secrets, so the exporter never logs or persists them: `optionsHash` is the SHA-256 of the canonical JSON (sorted keys) and `moduleHash` is the SHA-256 of the module file when the module is a path. The state `settings_hash`, the `.meta.json` sidecar and the `--json-logs` summary contain the module, plugin name, API version and hashes only. Invalid JSON or a plugin whose `apiVersion`, `name` or `create` is missing fails with exit code 2 before connecting to Telegram.

#### Limits

Plugin exports are deliberately small in v1:

- Single file, text only. The plugin writes through `context.write`; the exporter owns the partial file and the final rename.
- No chunking, zstd compression, resume or incremental mode. `--max-tokens`, `--compression zstd`, `--resume` and `--incremental` are rejected with exit code 2; `--restart` discards a leftover partial.
- No default extension: pass `--output` explicitly (or set `output` in a profile). The path must not be a directory.
- `--preset` and `--format` cannot be combined with a plugin; the plugin defines the format. State rows and the sidecar record `format: "plugin"`.
- A plugin failure is reported with the plugin name and the export stage. The message text and options are not echoed, and the `.partial` file is kept.

The example CSV plugin writes a header in `init` and one escaped row per message in `onBatch`. It supports `separator` (default `,`) and `columns` (default `id,date,sender_id,sender_name,reply_to_id,thread_root_id,text`); available columns also include `reply_to_exported`, `edited_at` and `media_type`, `media_path`, `media_size`, `media_mime`, `media_sha256`. Quotes, commas, newlines and null values are handled. The conformance suite in `test/plugin-conformance.test.mjs` doubles as executable documentation.

### Environment

| Variable | Meaning |
|---|---|
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | Telegram API credentials. They override `credentials.json`. |
| `TELEGRAM_EXPORT_STATE_DB` | State database path. The CLI and TUI share this state. |
| `TELEGRAM_EXPORT_PROFILES` | Profiles file path. `--profiles` overrides it. |
| `TELEGRAM_EXPORT_FORMAT` | `toon`, `jsonl`, `markdown` or `sqlite`. |
| `TELEGRAM_EXPORT_THREADING` | `flat`, `nested` or `both`. |
| `TELEGRAM_EXPORT_COMPRESSION` | `none` or `zstd`. |
| `TELEGRAM_EXPORT_FIELDS` | `all`, or a comma-separated field list. |
| `TELEGRAM_EXPORT_TOKENIZER` | `o200k`, `cl100k`, `claude`, `gemini` or `generic`. |
| `TELEGRAM_EXPORT_OUTPUT_DIR` | Default output directory. |
| `TELEGRAM_EXPORT_FAST` | `1`/`true`/`yes`/`on` enables the opt-in fast fetch; `0`/`false`/`no`/`off` disables it and overrides a fast profile. |
| `TELEGRAM_EXPORT_REDACT` | `none`, `basic` or `strict`. |
| `TELEGRAM_EXPORT_REDACT_IDS` | `none`, `hash` or `placeholder`. |
| `TELEGRAM_EXPORT_REDACTIONS` | Redaction map path. `--redactions` overrides it. |
| `TELEGRAM_EXPORT_MEDIA` | `none`, `photos` or `all`. |
| `TELEGRAM_EXPORT_MEDIA_TYPES` | Comma-separated `photo,video,audio,document` list. |
| `TELEGRAM_EXPORT_MEDIA_MAX_SIZE` | Maximum declared media size in bytes. |
| `TELEGRAM_EXPORT_MEDIA_DIR` | Media directory. `--media-dir` overrides it. |
| `TELEGRAM_EXPORT_PRESET` | `none`, `qa`, `decisions` or `action-items`. `--preset` overrides it. |
| `TELEGRAM_EXPORT_PRESET_RULES` | Preset rules override path. `--preset-rules` overrides it. |
| `TELEGRAM_EXPORT_FORMATTER` | Formatter plugin module. `--formatter` overrides it. |
| `TELEGRAM_EXPORT_FORMATTER_OPTIONS` | JSON options for the formatter plugin. `--formatter-options` overrides it. |

Invalid environment values are configuration errors and name the variable in the message.

### Redaction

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

### Media downloads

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

### Progress, logs and stdout

Export data is always written to the output file or folder. Human progress, phase messages and the final summary go to stderr. The summary line includes the path, message count, bytes, tokens and chunks.

With `--json-logs`, every stderr line is a standalone JSON object with an ISO timestamp and an `event` field (`phase`, `progress`, `warning`, `nothing-to-resume`, `nothing-new`, `error` or `cancelled`). On success, stdout contains exactly one JSON object:

```json
{"status":"done","output":"/exports/release.jsonl","format":"jsonl","messages":1200,"bytes":1234567,"tokens":345678,"chunks":0,"export_id":"…","mode":"incremental","added":12,"skipped_edits":0}
```

`mode` is `full` or `incremental`; `added` is the number of messages this run wrote, and `skipped_edits` counts edited messages that were left unchanged because edit history is not exported yet. When a profile is used, the summary also includes `profile` and `profile_hash`; non-profile summaries do not add those keys. A preset run adds `preset: {name, rules_hash}`. When media is enabled, the summary adds `media: {mode, types, max_bytes, dir, files, bytes}` and the human `Done` line includes the media file count and size. Text-only summaries and outputs do not change.

On error or cancellation, stdout stays empty and the error or cancellation event is written to stderr. `--quiet` suppresses human progress, but errors are still shown.

### Resume and partial files

Single-file JSONL exports without compression and SQLite exports can be resumed. Chunked and zstd-compressed exports cannot be resumed; if their partial output exists, the CLI exits with code 2 and asks you to delete or move it.

- `--resume` continues an unfinished export. If nothing is unfinished it prints `No unfinished export found; nothing to resume.` and exits 0.
- `--restart` abandons an unfinished export and starts over. It never deletes the final output, so `--overwrite` is still required when the final path exists. For a preset it discards the preset partial and abandons its running state rows.
- Without either flag, an existing unfinished export is a configuration error.
- Preset exports are single-file datasets and never support resume or incremental mode. `--resume` and `--incremental` exit 2; use `--restart` to discard a preset partial.
- `SIGINT` and `SIGTERM` abort a running export. `runExport` records the cancellation, the partial output is kept, and the CLI exits 5. A second signal may force the process to exit.

### Incremental exports

`--incremental` appends messages that arrived after the last completed run to a finished single-file output. It supports JSONL, TOON, Markdown and SQLite, requires the same chat, fields, threading, range, format and output path as the completed run, and never runs a full export by itself: without a completed base it exits 2 with `Run a full export first.` The interactive app offers the same choice on the Mode screen and checks for a completed output before starting.

- JSONL appends to the final file; a torn trailing line is removed first. The next run treats the file as the source of truth.
- Markdown and TOON stage new records in `<output>.partial` and merge them into the final file only on success. Markdown adds an `## Incremental run · <timestamp> · <export_id>` separator and keeps the original bytes as a prefix. TOON updates `message_count` and adds `updated_at` and `last_run_id`, preserving `exported_at` and the original rows.
- SQLite inserts into the final database with `INSERT OR IGNORE`, keeps the FTS index in sync, preserves `export_meta.exported_at`, and updates `export_id`, `message_count`, `total_tokens` and `updated_at`.
- A no-op run writes nothing and reports `Nothing new; output unchanged.`
- Edited messages (same id, different content hash) are skipped with a warning until edit history is exported. Old rows and versions are not changed.
- Chunked and zstd-compressed outputs cannot be extended: the CLI exits 2 before connecting. `--incremental` cannot be combined with `--overwrite`, `--resume` or `--restart`.
- Markdown has no machine-readable message ids, so its verification is limited to the state checkpoint and the existence of the file. It also cannot recover parent text or ids from an earlier run, so a new reply to an older message is shown without a parent quote and may be marked as not exported. Use JSONL, TOON or SQLite when exact reply metadata matters.

The sidecar `<output>.meta.json` is updated only when a run actually adds messages. It keeps `schema_version: 1` and adds `mode` (`full` or `incremental`), `first_date`, `added`, `profile` (`{name, hash}` or `null`), `redaction` (`{mode, ids, map_hash}` or `null`) and `media` (`{mode, dir, files, bytes}` or `null`); existing readers can ignore the extra fields. A preset run additionally writes `preset: {name, rules_hash}` and `preset_schema_version: 1`; non-preset sidecars do not gain either key. `mode`, `first_message_date`, nullable `profile_name`/`profile_hash`, redaction provenance (`redaction`, `redact_ids`, `redactions_hash`), media provenance (`media_mode`, `media_files`, `media_bytes`) and preset provenance (`preset`, `preset_rules_hash`) are stored on every state row in schema version 6. Older state databases migrate in one transaction and keep their rows with `preset = 'none'`.

### Fast mode (CLI-only)

`--fast` (or `TELEGRAM_EXPORT_FAST=1`, or `"fast": true` in a profile) is an opt-in fetch strategy for full text exports. It is never the default.

```bash
telegram-export-cli export --chat "-1001234567890" --output ./chat.jsonl \
  --format jsonl --fast
```

- Fast mode asks for the oldest and newest message ids, splits the id range into contiguous blocks, and fetches up to four blocks concurrently with `messages.getHistory` or, for a topic, `messages.getReplies`. Each block is paginated with `minId`/`maxId` and `offsetId`.
- When Telegram allows it, the range requests run inside an MTProto takeout session (`account.initTakeoutSession` / `InvokeWithTakeout` / `account.finishTakeoutSession`). If a takeout session is unavailable, the export prints a warning and continues with parallel requests without one. `TAKEOUT_INVALID` and `TAKEOUT_REQUIRED` are reported clearly. A very long `TAKEOUT_INIT_DELAY` (over 15 minutes) also falls back instead of blocking the CLI for hours; short delays are retried with jitter.
- Results are deduplicated by message id and sorted ascending before the existing formatter pipeline, so filters, presets, plugins, chunking and redaction behave exactly as in a normal export. The same settings and messages produce byte-identical output; fast mode does not change `hashSettings()` and is not recorded in the sidecar.
- Fast mode buffers the fetched message list in memory before it creates the writer and the state row. A very large chat therefore needs enough RAM for all its text, and a failed fetch leaves no partial output or state row behind.
- Full exports only: `--resume` and `--incremental` (including a profile mode) exit 2 before connecting. Media downloads are not takeout-aware, so `--media` other than `none` also exits 2. `--restart` is allowed.
- A `FLOOD_WAIT_<seconds>` while fetching waits the requested time and retries the same page. After three flood waits or 15 minutes of total waiting the CLI exits 4. Flood waits during takeout initialization are retried the same way. The fetch runs before the writer and the state row are created, so a failed fast fetch leaves no partial output and no zombie state row.
- Fast mode is advanced: parallel requests and takeout sessions may hit account limits. It has no speed guarantee, and this repository contains no live Telegram benchmark because that needs your own credentials and account. Correctness, ordering, deduplication and concurrency are covered with mock clients.
- The TUI has no fast toggle and does not run fast mode. Fast profiles are CLI-only: the Profiles screen shows `fast (CLI-only)` and blocks applying them. Use `telegram-export-cli export --profile <name>` for those profiles.
- Output and error behaviour is otherwise unchanged: exit 3 for authentication failures, 4 for exhausted flood waits, and 5 for a fetch or takeout failure after the run started.

### Vector push (Qdrant)

`push` turns an existing export into Qdrant points. It never reads Telegram, never opens the Telegram session or the state database, and is never part of the TUI export flow. No Telegram credentials are required.

```bash
telegram-export-cli push --input ./release.jsonl --collection release --embeddings openai
telegram-export-cli push --input ./release.sqlite --collection release --embeddings ollama
telegram-export-cli push --input ./release.jsonl --collection release \
  --embeddings none --embeddings-file ./vectors.jsonl --chat-id -1001234567890
```

Input is one JSONL file or one SQLite export with a `messages` table. Chunk folders, TOON, Markdown, `.zst` files and preset datasets are rejected with exit 2. JSONL reads `<input>.meta.json` for `chat_id`, `chat_title` and `topic_id`; raw JSONL without a sidecar needs `--chat-id` (and optionally `--chat-title`). SQLite reads `export_meta.group_id`, `group` and `topic_id`. Rows without a message id and messages with empty text are skipped and counted; a SQLite export whose `id` column was not selected fails with `Export has no message ids; re-export with Message ID selected.` Media files are never opened; `media_path` and `media_type` are copied into the payload when the export has them.

There is one point per message and no token chunking. The embedding input is the exported `text` as-is, so long messages are sent to the provider unchanged and a provider context-length error is reported with the provider name and HTTP status. If the export was redacted, the redacted text is what gets embedded and hashed.

Point ids are deterministic: `sha256("<chat_id>:<message_id>")` formatted as a UUID. The payload contains `chat_id`, `chat_title`, `topic_id`, `message_id`, `date`, `sender_id`, `sender_name`, `reply_to_id`, `thread_root_id`, `text`, `content_hash`, `source_format`, `exported_at`, and `media_path`/`media_type` when present. API keys, provider options and request bodies are never included.

A rerun is idempotent by `(chat_id, message_id, content_hash)`: existing point payloads are retrieved in batches, unchanged content hashes are skipped without embedding or upserting, and only new or changed messages are embedded and upserted. **Deletions are not detected.** If a source message disappears from a later export, its old point remains in the collection. Re-run with `--recreate` to delete and rebuild the collection when removals matter.

| Provider | Default model | Default endpoint | Credential |
|---|---|---|---|
| `openai` | `text-embedding-3-small` | `https://api.openai.com/v1/embeddings` | `OPENAI_API_KEY` (required) |
| `ollama` | `nomic-embed-text` | `${OLLAMA_URL:-http://localhost:11434}/api/embed` | `OLLAMA_API_KEY` (optional) |
| `none` | — | `--embeddings-file` JSONL | none |

`--embedding-url` overrides the endpoint, `--embedding-model` overrides the model, and `--embedding-dimensions` sets the OpenAI `dimensions` request field. `none` reads one JSON object per line with `message_id` (or `id`) and a numeric `vector`; every message that needs embedding must have a vector, all vectors must have the same finite dimension. Provider requests time out after 30 seconds and retry 429/5xx responses with backoff.

Qdrant uses `--qdrant-url`, then `QDRANT_URL`, then `http://localhost:6333`; `QDRANT_API_KEY` is sent as the `api-key` header. The collection is created after the first successful embedding batch. If it already exists, its vector size must match this run (OpenAI dimensions or the BYO file dimension when known) or the command exits 2; `--recreate` deletes it first. Collection names may contain letters, digits, hyphens and underscores.

`--batch-size` is 1-256 (default 64); Qdrant retrieval uses batches of at most 256 ids and upserts at most 64 points per request. `--limit` caps input messages for testing. `--quiet` suppresses human progress. With `--json-logs`, progress and errors are one JSON object per line on stderr and stdout contains exactly one summary object:

```json
{"status":"complete","collection":"release","scanned":1200,"messages":1198,"embedded":12,"skipped":1188,"upserted":12,"dimension":1536,"provider":"openai","model":"text-embedding-3-small"}
```

`status` is `complete`, `unchanged` or `nothing-to-push`. Push exit codes are 0 for success or nothing to do, 2 for configuration/input/collection-size errors, 5 for an embedding or Qdrant failure after processing started, and 1 for an unexpected crash.

### Exit codes

| Code | Meaning |
|---:|---|
| 0 | Success, `list-chats` finished, `--resume` found nothing to resume, an incremental run found nothing new, or a push completed with nothing to do. |
| 2 | Configuration or usage error: bad flags, environment, profile, date, fields or topic; invalid or unwritable redaction map; missing credentials; unknown or ambiguous chat; output or partial conflict; missing or unverifiable incremental base; push input, options or collection vector size. |
| 3 | Authentication error: not signed in, or a fatal session error. Sign in once with `telegram-export`. |
| 4 | Flood wait exhausted: Telegram asked the client to wait longer than it waits automatically, or fast mode exhausted its flood-wait retries. The partial output is kept. |
| 5 | The export failed or was cancelled after it started; the partial output is kept. For fast mode, a takeout or fetch failure after the fetch phase started. For push, an embedding or Qdrant failure after processing started. |
| 1 | Unexpected crash, not a normal CLI failure. |

## Keyboard

| Key | Action |
|---|---|
| `↑` `↓` | Move between items or fields |
| `←` `→` | Cycle the media mode or maximum size on the Media screen; cycle a Privacy setting |
| `Enter` | Select, continue, start, or cycle a setting |
| `Esc` | Go back; while exporting, cancel |
| `Space` | Toggle a metadata field or a media type; toggle compression on the Format screen; cycle a Media or Privacy setting |
| `a` / `n` | Select all / no metadata fields |
| `q` | Quit from the home screen or result screen |
| `?` | Open help from the home screen |
| `Ctrl+C` | Quit, except while exporting, where it cancels the export |
| `c` | On a sign-in error, erase stored API credentials and open setup |

## Output formats

The Format screen explains what each format is best for:

| Format | Best for | What it writes |
|---|---|---|
| **TOON** (default) | Structured LLM input | Compact tabular records with the same fields as JSONL, usually fewer tokens. See [toonformat.dev](https://toonformat.dev/). |
| **JSONL** | Pipelines and compatibility | One JSON object per line. Streamable and easy to re-process. |
| **Markdown** | Reading and sharing | Readable transcript with bold senders, dates, message blocks and optional parent quotes. |
| **SQLite** | Search, RAG and analysis | Single database with `messages`, a `messages_fts` full-text index and a `threads` view. Media adds a `media` table when enabled. |

Single-file JSONL, TOON and Markdown exports also write `<output>.meta.json` next to the output with `schema_version` and export metadata. The sidecar also records `mode`, `first_date`, `added`, `profile`, `redaction`, `media` (`null` when media is off) and, for presets, `preset` plus `preset_schema_version`; an incremental run that adds nothing leaves the sidecar untouched. Chunked exports record the schema version and export ID in `manifest.json`, plus `profile_name`/`profile_hash` when a profile supplied defaults, a `redaction` object when redaction is enabled, and `media_mode`/`media_dir`/`media_files`/`media_bytes` when media is enabled. SQLite stores profile and redaction provenance in `export_meta` only when the corresponding feature is used; a non-redacted, non-media export adds no extra metadata keys.

Text formats can be compressed with **Zstandard**. Compression is not applied to SQLite. Unpack with:

```bash
zstd -d group.jsonl.zst
```

Zstandard is applied after the text file is written and reads the complete file into memory. For very large exports, write the format uncompressed and compress it with the `zstd` CLI afterwards.

### Token chunking

Token chunking is optional and off by default. When enabled, the output becomes a folder:

```text
release-planning-2026-01-15/
  manifest.json
  chunk-001.toon
  chunk-002.toon
  chunk-003.toon
```

- **Budget**: 4k, 8k, 16k, 32k, 64k, 128k or a custom token count.
- **Token profile**: choose the tokenizer used to measure chunks.
- **Safety margin**: 0–20% headroom for approximate profiles.
- **Overlap**: repeat the last N messages at the start of the next chunk. Overlap counts toward the budget.
- **Threading** is selected before chunking, so token costs include automatic thread fields and Markdown parent quotes. Chunks stay chronological; a thread may cross chunk boundaries.
- Each chunk is independently usable; TOON and Markdown include a header, and `manifest.json` supplies group/topic metadata for every format.
- Zstandard compresses chunks independently.
- A message is never split. If one message exceeds the budget, it is kept alone and marked `oversized` in the manifest.
- SQLite is not chunked: it stays one searchable database, and the token total is stored in `export_meta`.

#### Token profiles

| Profile | Accuracy | Use |
|---|---|---|
| **OpenAI o200k** | Exact | GPT-4o / GPT-4.1 |
| **OpenAI cl100k** | Exact | GPT-4 / GPT-3.5 |
| **Claude (approx.)** | Approximate | Claude budgeting with a safety margin |
| **Gemini (approx.)** | Approximate | Gemini budgeting with a safety margin |
| **Generic estimate** | Approximate | Fast character-based estimate, conservative for Cyrillic |

The default profile is **OpenAI o200k**. Change it for Claude/Gemini or a model-independent estimate.

Tokenizers run locally in the app. They do not call an API, require an API key, or cost money. Only sending the resulting text to a paid model/API costs tokens.

### Conversation threading

The **Threading** screen chooses how replies are represented. Threading is computed while messages stream oldest-first, so no second pass or persistent thread index is needed.

| Mode | JSONL, TOON and SQLite | Markdown |
|---|---|---|
| **Flat** (default) | Current behavior. `reply_to_id` is included only when selected in Fields. | Current behavior. `> Replying to #id` appears only when Reply target is selected. |
| **Nested** | Adds `reply_to_id`, `reply_to_exported` and `thread_root_id` after the selected fields. | Quotes the immediate parent; no `Replying to` line. |
| **Both** | Same automatic fields as Nested. | Keeps `> Replying to #id` and adds the quoted immediate parent. |

Automatic thread fields:

| Field | Value |
|---|---|
| `reply_to_id` | Parent message ID, or `null` for a root. |
| `reply_to_exported` | `true` when the parent is in the export, `false` for an orphan, `null` for a root. |
| `thread_root_id` | Root message ID. For an orphan, the missing parent ID. |

For example, root `#101` has `reply_to_id: null`, `reply_to_exported: null` and `thread_root_id: 101`. A reply to `#101` has `reply_to_id: 101`, `reply_to_exported: true` and `thread_root_id: 101`. A reply to a missing `#999` has `reply_to_id: 999`, `reply_to_exported: false` and `thread_root_id: 999`.

Thread roots are deterministic for the same exported message set. There is no general cross-run thread index: exporting disjoint ranges may change an orphan's root if the missing parent is included in another export. Incremental exports are the exception: JSONL, TOON and SQLite seed the thread index from the previous output, so a reply to an older message keeps the same root and `reply_to_exported: true`. Markdown has no machine-readable thread fields and keeps its existing behavior.

A three-level chain such as `101 → 102 → 104` quotes only the immediate parent (`#102`), not the whole chain. With Nested, the existing example renders:

```markdown
**Dmitry** · 2026-01-15 10:07
> **Maria** · 2026-01-15 10:03
> Thanks @alex. I'll add the notes to #planning.
16:00 works for me. See #release for the updated link.
```

With Both, the same message starts with the flat reply line:

```markdown
**Dmitry** · 2026-01-15 10:07
> Replying to #102
> **Maria** · 2026-01-15 10:03
> Thanks @alex. I'll add the notes to #planning.
16:00 works for me. See #release for the updated link.
```

The quote header includes sender and date only when those fields are selected; the parent text is always quoted. Parent text lines are prefixed with `> `. An orphan reply in Nested shows `> (message #999 was not exported)`; in Both it shows both `> Replying to #999` and `> (message #999 was not exported)`.

SQLite always adds `reply_to_exported INTEGER` and `thread_root_id INTEGER` to `messages`, indexes `reply_to_id` and `thread_root_id`, stores the mode in `export_meta.threading`, and creates a `threads` view:

| Column | Meaning |
|---|---|
| `root_id` | `thread_root_id` |
| `message_count` | Number of exported messages in the thread |
| `started_at` | Earliest `date` in the thread |
| `root_exported` | Whether `root_id` exists in `messages` |

```sql
SELECT root_id, message_count, started_at, root_exported
FROM threads
ORDER BY started_at;
```

In Flat mode `thread_root_id` and `reply_to_exported` stay `NULL`, and `threads` returns no rows. JSONL and TOON add no automatic fields in Flat mode.

### Media in output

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

## Partial files and cancellation

The app writes to `<output>.partial` for single files, or `<output>.partial/` for chunked exports, and renames it to the final path only after a successful run. During a run it may also create temporary `.raw` (Zstandard/TOON) and `.rows` (TOON) files. If you cancel or the export fails, the partial file or folder is kept so nothing already written is lost; chunked exports also get a `manifest.json` with `"status": "partial"`.

A single-file JSONL or SQLite export that was killed or interrupted by an app crash can be resumed. On the review step the app checks the export state database and offers Resume, Start over or Back. JSONL resumes after the last record kept in the partial file, so messages are not written twice; when Message ID is not selected, only rows confirmed by the state checkpoint are kept, which may restart from an earlier checkpoint rather than risk duplicates. SQLite resumes from the partial database itself: its rows, unique message ids and full-text index are the source of truth, and the state checkpoint is used only to detect a database that fell behind. A resumed SQLite export updates the same state row and keeps `export_meta` totals coherent with the retained rows. Chunked and Zstandard-compressed JSONL exports are not resumable; delete or move their partial output before exporting to the same path again. An existing partial output is never overwritten automatically.

Telegram rate limits up to five minutes are waited out automatically. Longer waits fail with an error, and the partial file is retained.

## Limitations and privacy

Only messages accessible to the signed-in account through Telegram's history API can be exported. Deleted or inaccessible messages cannot be recovered, and history visibility, group migrations, and Telegram API behavior can limit completeness.

Exports can contain personal or confidential data. Secure the files, respect participant privacy, and consider your obligations before uploading them to an LLM provider. Large exports may exceed a model's context window; use token chunking to split them. Semantic summarization is outside this tool.

`--redact` is best-effort and may miss PII. It recognises common patterns and names of senders seen during the run; it cannot find every name, mention or unusual identifier. The redaction map contains the original values and must be protected like the export itself. Review a redacted export before sharing it, especially in strict mode.

Media files are raw Telegram downloads. Redaction applies to captions and text, not to image or document contents, and the downloader deliberately discards the original file name. Generated names still reveal the Telegram message id and file type, the media sidecar/manifest records the media directory, size and SHA-256, and the files themselves may contain personal or confidential data. Protect the `.media` directory like the export.

Pushing sends the exported text to the selected embedding provider (OpenAI, a local or remote Ollama, or a BYO vector file). That provider's data handling terms apply, and the resulting Qdrant payloads and vectors should be protected like the export itself. Push does not detect deletions, so remove or rebuild the collection when source messages disappear.

Run `npm test` for the tokenizer, chunking, threading, resume, push, TUI and headless CLI tests. The CLI tests use a mocked Telegram client, temporary state databases and local in-process fake HTTP servers for push; they do not make external network connections. A live export requires your own Telegram account and credentials, and a live push requires a Qdrant instance and an embedding provider.
