# syntax=docker/dockerfile:1

# Build stage. Keep the same Debian release as the runtime stage so the
# better-sqlite3 native binding compiled/downloaded here matches the runtime
# glibc.
FROM node:20-bookworm-slim AS builder

ENV NODE_ENV=development

# Prebuilt better-sqlite3 binaries are normally downloaded. Install a small
# toolchain as a fallback for platforms without a matching prebuild.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# `npm ci` runs the package `prepare` script (`npm run build`), so src and
# tsconfig.json must be present before installing. Do not use
# --ignore-scripts: better-sqlite3 needs its install script.
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src

RUN npm ci \
 && test -f dist/headless.js \
 && test -f dist/cli.js \
 && test -f dist/mcp.js \
 && npm prune --omit=dev \
 && find node_modules -type f -name '*.map' -delete \
 && find node_modules -type f -name '*.md' \
      ! -iname 'license*' ! -iname 'copying*' ! -iname 'notice*' -delete \
 && find node_modules -type d \( -name test -o -name tests -o -name __tests__ \) \
      -prune -exec rm -rf {} + \
 && npm cache clean --force \
 && rm -rf /root/.npm

# Runtime stage.
FROM node:20-bookworm-slim AS runtime

LABEL org.opencontainers.image.title="t-pull" \
      org.opencontainers.image.description="Export Telegram group chats and forum topics to TOON, JSONL, Markdown or SQLite for LLM, RAG and data workflows. TUI, CLI and MCP server." \
      org.opencontainers.image.source="https://github.com/popov-ea/t-pull"

# Non-root account. The fixed UID/GID makes bind-mount ownership predictable
# and lets named volumes inherit writable ownership from the image.
RUN groupadd --gid 10001 telegram \
 && useradd --uid 10001 --gid 10001 --home-dir /home/telegram \
      --shell /usr/sbin/nologin --create-home telegram \
 && install -d -o 10001 -g 10001 -m 0755 /data \
 && install -d -o 10001 -g 10001 -m 0700 /home/telegram/.config/t-pull

WORKDIR /app

# Only runtime files: package metadata, production dependencies and compiled
# output. Sources, tests, schema files and user exports stay out of the image.
COPY --from=builder --chown=10001:10001 /app/package.json ./package.json
COPY --chown=10001:10001 LICENSE ./LICENSE
COPY --from=builder --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=builder --chown=10001:10001 /app/dist ./dist

RUN chmod 0755 /app/dist/headless.js /app/dist/mcp.js \
 && ln -s /app/dist/headless.js /usr/local/bin/t-pull-cli \
 && ln -s /app/dist/mcp.js /usr/local/bin/t-pull-mcp

ENV NODE_ENV=production \
    HOME=/home/telegram \
    T_PULL_STATE_DB=/home/telegram/.config/t-pull/state.sqlite

WORKDIR /data
USER 10001:10001
VOLUME ["/data", "/home/telegram/.config/t-pull"]

# Offline check only: --version reads package.json and makes no network calls.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "/app/dist/headless.js", "--version"]

ENTRYPOINT ["node", "/app/dist/headless.js"]
CMD ["--help"]
