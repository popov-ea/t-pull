# telegram-export

An interactive terminal app that exports the text of a Telegram group to chronological JSONL, suitable for further processing with an LLM. It signs in with your own Telegram account through [teleproto](https://www.npmjs.com/package/teleproto), the maintained fork of GramJS.

The app is TUI-only: there are no export commands or flags. Everything is configured on screen. The interface is in English.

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

`npm start` runs `node dist/cli.js`. The app must run in a real terminal; it refuses to start when stdin or stdout is not a TTY.

```bash
node dist/cli.js --help
node dist/cli.js --version
```

## Run from any folder

Link the package into the global npm bin directory once:

```bash
cd "/Users/egor.p/Documents/Default Project/telegram-export"
npm link
```

After that, run `telegram-export` from any directory. `npm link` runs the `prepare` script, so `dist/` is built automatically.

To refresh after source changes, run `npm run build` (or keep `npm run dev` running in another terminal). If you switch Node versions with nvm, run `npm link` again for the active version. To remove the global command:

```bash
npm unlink -g telegram-export
```

## First run

1. **Setup** asks for the API ID and API hash. They are stored in `~/.config/telegram-export/credentials.json` with user-only permissions. If you prefer environment variables, set both `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`; they take precedence and the setup screen is skipped. Unset both to enter credentials in the app instead.
2. **Sign in** asks for your phone number in international format, the login code Telegram sends, and your two-step verification password if the account uses one. The password is never stored.
3. The reusable session is stored in `~/.config/telegram-export/session`. **It grants account access**, so protect it like a password. Use **Account → s** to sign out; the local session is deleted. If Telegram rejects the stored API credentials, press `c` on the sign-in screen while an error is shown to erase them and enter new values.

All files live in `~/.config/telegram-export/`:

| File | Contents |
|---|---|
| `credentials.json` | API ID and API hash |
| `session` | Telegram session string |
| `config.json` | Last output directory and selected metadata fields |

The directory is created with mode `0700`, and the files with mode `0600`.

## Exporting

The flow is:

```
Home → Group → Topic (forums only) → Fields → Range → Output → Review → Running → Result
```

- **Group** lists groups and supergroups, including archived ones. Type to filter by title, username, or ID.
- **Topic** appears for groups with topics enabled. Choose a topic or **Entire group**. The General topic is listed as a normal topic.
- **Fields** selects the metadata to include. `text` is always exported.
- **Range** optionally sets a `since` date, an `until` date, and a maximum message count. Dates are UTC and inclusive. Leave a field empty for no restriction.
- **Output** sets the JSONL path. `~` expands to your home directory, and missing folders are created. If the file already exists, the app asks before replacing it.
- **Review** shows the full configuration. Nothing is written until you press Enter.
- **Running** shows progress and can be cancelled with Esc or Ctrl+C.

## Keyboard

| Key | Action |
|---|---|
| `↑` `↓` | Move between items or fields |
| `Enter` | Select, continue, or start |
| `Esc` | Go back; while exporting, cancel |
| `Space` | Toggle a metadata field |
| `a` / `n` | Select all / no metadata fields |
| `q` | Quit from the home screen or result screen |
| `?` | Open help from the home screen |
| `Ctrl+C` | Quit, except while exporting, where it cancels the export |
| `c` | On a sign-in error, erase stored API credentials and open setup |

## Output format

Each line is one JSON object. `text` is always present. Selected metadata fields are added when Telegram provides them:

| Field | Meaning |
|---|---|
| `id` | Telegram message ID |
| `date` | UTC timestamp, ISO 8601 |
| `sender_id` | Sender ID as a string |
| `sender_name` | Display name when available |
| `reply_to_id` | ID of the message this one replies to |
| `edited_at` | UTC timestamp of the last edit, when edited |

Example:

```json
{"text":"Hello","id":12345,"date":"2026-01-15T10:00:00.000Z","sender_id":"123456789","sender_name":"Alex"}
```

Only text and captions are exported. Messages without text are skipped, including media-only messages and service messages. Media files are never downloaded. Text is preserved, including line breaks.

## Partial files and cancellation

The app writes to `<output>.partial` and renames it to the final path only after a successful run. If you cancel or the export fails, the partial file is kept so nothing already written is lost. There is no resume: delete or move the partial file before exporting to the same path again. An existing partial file is never overwritten automatically.

Telegram rate limits up to five minutes are waited out automatically. Longer waits fail with an error, and the partial file is retained.

## Limitations and privacy

Only messages accessible to the signed-in account through Telegram's history API can be exported. Deleted or inaccessible messages cannot be recovered, and history visibility, group migrations, and Telegram API behavior can limit completeness.

Exports can contain personal or confidential data. Secure the files, respect participant privacy, and consider your obligations before uploading them to an LLM provider. Large exports may exceed a model's context window; chunking and summarization are outside this tool.

No automated tests are included yet. A live export requires your own Telegram account and credentials.
