# Docker and distribution

> Part of [t-pull](../README.md). Related: [Installation](install.md), [Headless CLI](cli.md), [Privacy](privacy.md).

## Docker

The Docker image runs `t-pull-cli`, the no-TTY headless CLI, as the non-root user `10001:10001`. The interactive TUI needs a real terminal, so use it on the host or in a one-off container started with `-it` (see [Signing in with Docker](#signing-in-with-docker)).

### Build the image

```bash
docker build -t t-pull:local .
```

The build is multi-stage. The builder installs the native build toolchain only as a fallback for `better-sqlite3`, runs `npm ci` (which also runs `npm run build` through the `prepare` script), then removes development dependencies. The runtime stage copies only `package.json`, production `node_modules` and `dist` into `node:20-bookworm-slim`. `.dockerignore` keeps `.git`, tests, local exports, SQLite files and configuration out of the build context.

The image content size reported by `docker image inspect` is about 88 MB, below the 300 MB budget enforced by CI. Docker Desktop's image list can show a larger disk usage because it reports unpacked snapshot usage rather than compressed content size.

```bash
docker image inspect t-pull:local --format '{{.Size}}'
docker run --rm t-pull:local --version
docker run --rm t-pull:local --help
```

### Run the headless CLI

The entry point is the headless CLI, so arguments after the image name go directly to `t-pull-cli`:

```bash
docker run --rm t-pull:local list-profiles --json
```

An export additionally needs credentials, a session and mounted volumes. Mount `/data` for output and a volume for the configuration, credentials, session, profiles and state database:

| Container path | Contents |
|---|---|
| `/data` | Recommended output directory (`--output /data/...`) and media directories. |
| `/home/telegram/.config/t-pull` | `credentials.json`, `session`, `config.json`, `profiles.json`, redaction maps and `state.sqlite`. |

```bash
mkdir -p exports
sudo chown -R 10001:10001 exports   # Linux bind mounts; skip if Docker Desktop handles it

docker run --rm \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -v "$PWD/exports:/data" \
  -v t-pull-config:/home/telegram/.config/t-pull \
  t-pull:local \
  export --chat "-1001234567890" --output /data/chat.jsonl --format jsonl
```

`-e TELEGRAM_API_ID -e TELEGRAM_API_HASH` passes the values from your shell without writing them into the image or the compose file. The image also sets `HOME=/home/telegram` and `T_PULL_STATE_DB=/home/telegram/.config/t-pull/state.sqlite`, so that state database lives in the config volume. Set `T_PULL_STATE_DB` explicitly if you want it elsewhere.

Profiles work the same way. Put `profiles.json` on a mounted path and point the CLI at it:

```bash
docker run --rm \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -e T_PULL_PROFILES=/data/profiles.json \
  -v "$PWD/exports:/data" \
  -v "$PWD/profiles.json:/data/profiles.json:ro" \
  -v t-pull-config:/home/telegram/.config/t-pull \
  t-pull:local \
  export --profile weekly-rag --output /data/weekly.jsonl
```

An export needs Telegram credentials and a signed-in session; the image contains neither. A container without credentials exits with code 2 and a configuration error before contacting Telegram. A container with credentials but no session exits with code 3 and asks you to sign in once.

### Run the MCP server

The MCP server is a separate stdio process, so override the image entrypoint with `node` and keep stdin open with `-i`. For read-only use, mount the export and config read-only and pass `--read-only`:

```bash
docker run -i --rm \
  -v "$PWD/exports:/data:ro" \
  -v t-pull-config:/home/telegram/.config/t-pull:ro \
  --entrypoint node \
  t-pull:local /app/dist/mcp.js --export /data/chat.sqlite --read-only
```

To let MCP start Telegram exports, make `/data` and the config volume writable. The saved session and credentials in the config volume are then used by background export jobs:

```bash
docker run -i --rm \
  -v "$PWD/exports:/data" \
  -v t-pull-config:/home/telegram/.config/t-pull \
  --entrypoint node \
  t-pull:local /app/dist/mcp.js --export /data/chat.sqlite
```

The image also provides `/usr/local/bin/t-pull-mcp`, so `--entrypoint t-pull-mcp` works with the same arguments. The server stays UID 10001. In write mode, bind mounts must be writable by that UID. See [MCP server](mcp.md) for client configuration and the full tool list.

### Signing in with Docker

The sign-in flow is interactive. The easiest approach is to sign in once in a one-off container that uses the same named configuration volume as later headless runs:

```bash
docker run --rm -it \
  -e TELEGRAM_API_ID \
  -e TELEGRAM_API_HASH \
  -v t-pull-config:/home/telegram/.config/t-pull \
  --entrypoint node t-pull:local /app/dist/cli.js
```

The TUI requires a TTY, so `-it` is mandatory. When it finishes, run exports with the same `-v t-pull-config:/home/telegram/.config/t-pull` mount; the session and credentials are already there.

If you prefer to sign in with the host TUI (`npm start`), bind-mount the host configuration directory instead:

```bash
docker run --rm -it \
  --user "$(id -u):$(id -g)" \
  -v "$HOME/.config/t-pull:/home/telegram/.config/t-pull" \
  --entrypoint node t-pull:local /app/dist/cli.js
```

Use the same `--user` and mount for later headless runs. Config files are mode `0600`, so the container process must run as the UID that owns them; a UID mismatch is a permission error. The container's default UID is 10001, which is why a named config volume is less fuss. Never loosen the files to world-readable and never run the container as root.

### Non-root and volumes

The image declares `USER 10001:10001` and `VOLUME ["/data", "/home/telegram/.config/t-pull"]`. New named volumes inherit writable ownership from the image. Bind-mounted host directories keep their host ownership, so UID 10001 must be able to write them:

```bash
mkdir -p exports
sudo chown -R 10001:10001 exports
```

On Docker Desktop for macOS and Windows, file sharing usually makes this unnecessary. On Linux, either chown the directory or use a named volume for `/data` as well. Running as root with `--user root` hides permission problems and is not supported.

### Docker Compose example

`docker-compose.example.yml` builds the image locally by default, sets the explicit non-root user, mounts `./exports:/data` and the `t-pull-config` named volume, passes credentials through and runs `list-chats`:

```bash
cp docker-compose.example.yml docker-compose.yml
export TELEGRAM_API_ID=...
export TELEGRAM_API_HASH=...
docker compose run --rm t-pull list-chats
docker compose run --rm t-pull export --chat "-1001234567890" --output /data/chat.jsonl --format jsonl
```

The compose file passes `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` through from your environment when they are set and leaves them unset otherwise, so `credentials.json` in the config volume still works. Use the published GHCR image by replacing `build: .` with `image: ghcr.io/popov-ea/t-pull:latest` after a release. Credentials are never baked into the image or the compose file. Keep the config volume private: it contains the session, which grants account access.

## Distribution and releases

This repository is not distributed as an npm package: `package.json` is intentionally `"private": true`, and there is no npm publication, Homebrew formula or Node.js single executable application (SEA) artifact. The supported ways to run it are from a checkout with `npm ci && npm run build`, or from a Docker image built from this repository or, after a release, from the published GHCR image.

`.github/workflows/release.yml` sanity-checks the npm package contents (`npm pack --dry-run`), publishes a multi-arch GHCR image (`linux/amd64`, `linux/arm64`) and creates a GitHub Release with notes from the matching `CHANGELOG.md` entry when a `v*` tag is pushed. No such image or release tag is published yet; the first release tag publishes both. npm/Homebrew/SEA releases would need an explicit release decision and the relevant credentials.
