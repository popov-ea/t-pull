# Development, tests and security

> Part of [t-pull](../README.md). Related: [Installation](install.md), [Headless CLI](cli.md), [Plugins](plugins.md).

## Tests and CI

```bash
npm ci
npm run build
npm test
```

`npm test` builds the TypeScript project and runs the Node test suite (341 tests at the time of writing). Tests use mock Telegram clients, temporary state databases, fake CLI processes for MCP jobs and in-process fake HTTP servers for Qdrant, OpenAI and Ollama; they do not make external network connections. The suite also covers the legacy config-directory migration and old `TELEGRAM_EXPORT_*` aliases. The Docker image build is covered by CI.

- `.github/workflows/ci.yml` runs tests, builds the image, checks non-root execution and enforces the 300 MB image budget.
- `.github/workflows/release.yml` publishes a multi-arch GHCR image on `v*` tags. It does not publish to npm.
- Dependency updates are handled by Dependabot (`.github/dependabot.yml`): npm, GitHub Actions and the Docker image are checked weekly, with npm minor/patch updates grouped into one PR. CI gates production dependencies by running `npm audit --omit=dev --audit-level=high` right after `npm ci` in the test job, so a high-severity production advisory fails the build. Dev-only findings are not gated; run `npm audit` locally to see them.
- A live export needs your Telegram credentials; a live push needs Qdrant and an embedding provider; a live fast-mode benchmark needs your Telegram account.

## Contributing

Issues and pull requests are welcome. Before opening a PR:

```bash
npm ci
npm test
```

Keep changes focused, add tests for behavior changes, and keep existing output formats byte-identical when a new feature is off. Do not commit Telegram credentials, session strings, API keys, exported chats, redaction maps or media files. Use a feature branch and a pull request; describe the user-visible behavior and the checks you ran.

By contributing, you agree that your contribution is licensed under the MIT License, the same license as this project. See [CONTRIBUTING.md](../CONTRIBUTING.md).

## Security

Report vulnerabilities privately through GitHub Security Advisories: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue containing a session string, API hash, exported chat, redaction map, OpenAI/Qdrant key, or other sensitive data.

The Telegram session file grants account access. Keep the config directory private, do not share session strings, and sign out if a session may have leaked. The exporter is read-only toward Telegram and does not send, edit or delete messages.
