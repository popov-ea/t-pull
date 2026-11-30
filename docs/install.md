# Installation and authentication

> Part of [t-pull](../README.md). Related: [Headless CLI](cli.md), [Docker](docker.md), [Privacy](privacy.md).

## Requirements

- Node.js 20 or later
- npm
- A Telegram account that can read the group you want to export
- An API ID and API hash from [my.telegram.org](https://my.telegram.org) under **API development tools**

## Installation

```bash
npm ci
npm run build
npm start
```

`npm start` runs `node dist/cli.js`. The TUI must run in a real terminal; it refuses to start when stdin or stdout is not a TTY.

`better-sqlite3` is a native module. If you switch Node versions, run `npm ci` again so the native module matches the active Node version.

```bash
node dist/cli.js --help
node dist/cli.js --version

node dist/headless.js --help
node dist/headless.js --version
npm run cli -- export --chat "Release planning" --output ./release-planning.jsonl --format jsonl
```

## First run and authentication

1. **Setup** asks for the API ID and API hash. They are stored in `~/.config/t-pull/credentials.json` with user-only permissions. If you prefer environment variables, set both `TELEGRAM_API_ID` and `TELEGRAM_API_HASH`; they take precedence and the setup screen is skipped. Unset both to enter credentials in the app instead.
2. **Sign in** asks for your phone number in international format, the login code Telegram sends, and your two-step verification password if the account uses one. The password is never stored.
3. The reusable session is stored in `~/.config/t-pull/session`. **It grants account access**, so protect it like a password. Use **Account → s** to sign out; the local session is deleted. If Telegram rejects the stored API credentials, press `c` on the sign-in screen while an error is shown to erase them and enter new values.

All files live in `~/.config/t-pull/`:

| File | Contents |
|---|---|
| `credentials.json` | API ID and API hash |
| `session` | Telegram session string |
| `config.json` | Last output directory, selected metadata fields, format and threading mode |
| `profiles.json` | Optional named export defaults shared by the TUI and CLI |
| `redactions.json` | Optional redaction map; contains original values and is always mode `0600` |
| `presets.json` | Optional preset cue/window overrides |
| `state.sqlite` | Central export history and exported-message state (schema version 6) |

The directory is created with mode `0700`, and the files with mode `0600`. Set `T_PULL_STATE_DB` to use a different path for the state database. Existing state databases are migrated in place when opened: schema version 1 adds the incremental columns as version 2, profile provenance as version 3, redaction provenance as version 4, media provenance as version 5, and preset provenance as version 6. Existing rows are preserved; media columns default to `none`/`0` and preset columns default to `'none'`/`NULL`. A redaction map is also stored here by default and contains original values, so it is always written with mode `0600`.

### Upgrading from telegram-export

On first start, `t-pull` moves an existing `~/.config/telegram-export` directory to `~/.config/t-pull`, preserving `credentials.json`, the Telegram session, profiles, redaction maps, presets and `state.sqlite`. If `~/.config/t-pull` already exists, it wins and the old directory is left untouched. Relative paths inside copied config files are not rewritten, so check custom profile, redaction or preset paths after the move.

The old `TELEGRAM_EXPORT_*` environment variables are still accepted as aliases for `T_PULL_*`; the new names win when both are set. `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` are unchanged. To move the directory manually, or to keep it for another tool, set `T_PULL_SKIP_CONFIG_MIGRATION=1` for the first run; `t-pull` will then use a fresh `~/.config/t-pull`.
