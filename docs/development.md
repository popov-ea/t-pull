# Development, tests and security

> Part of [t-pull](../README.md). Related: [Installation](install.md), [Headless CLI](cli.md), [Plugins](plugins.md).

## Tests and CI

```bash
npm ci
npm run build
npm test
```

`npm test` builds the TypeScript project and runs the Node test suite (341 tests at the time of writing). Tests use mock Telegram clients, temporary state databases, fake CLI processes for MCP jobs and in-process fake HTTP servers for Qdrant, OpenAI and Ollama; they do not make external network connections. The suite also covers the legacy config-directory migration and old `TELEGRAM_EXPORT_*` aliases. The Docker image build is covered by CI.

Quality gates:

```bash
npm run typecheck     # tsc --noEmit over the project
npm run lint          # ESLint (flat config; type-aware rules for src/**)
npm run test:coverage # test suite with Node's built-in coverage report
npm run check:coverage # fails when line coverage is below the floor (default 90%)
```

- Linting uses `eslint.config.js`: recommended rules for tests and examples, and recommended plus type-aware rules for `src/**` (project-scoped to `tsconfig.json`, which only includes `src/**`). `any` and `@ts-ignore` are banned in `src/`; justified exceptions are documented inline. Prettier is deliberately not used: the project does not reformat whole files, and introducing a formatter would rewrite the entire codebase.
- Coverage is measured with Node's built-in `--experimental-test-coverage` (no extra dependencies). The floor for covered lines is 90%, set slightly below the measured baseline (about 93% lines, 81% branches, 93% functions) so it is enforced without failing on existing code; override it with `COVERAGE_FLOOR`. Branch and function coverage are reported but not gated.
- `.github/workflows/ci.yml` runs the tests, `typecheck` and `lint` on a Node 20/22/24 matrix (Ubuntu), builds the image, checks non-root execution and enforces the 300 MB image budget.
- `.github/workflows/release.yml` publishes a multi-arch GHCR image on `v*` tags. It does not publish to npm.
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
