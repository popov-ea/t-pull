# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-31

**Version note.** A commit in the history is titled "v2.0: presets, plugin API, vector push,
fast mode" (`e127c02`). That number was an internal feature milestone, not a public version; the
package version was `0.3.0` at the time. Public versioning starts with this release at `1.0.0`.

### Added

First public release of the current feature set:

- Export Telegram group chats and forum topics to TOON, JSONL, Markdown or SQLite, with optional
  Zstandard compression, over MTProto with your own Telegram account (no Telegram Desktop).
- Token-aware chunking with per-output token budgets (exact OpenAI tokenizers, approximate
  Claude/Gemini profiles), overlap and a `manifest.json` per chunked output.
- Conversation threading in exported output.
- Crash-safe resume for JSONL and SQLite exports; incremental single-file exports.
- Opt-in best-effort redaction and opt-in media downloads.
- Deterministic extraction presets (single-file JSONL) and the formatter plugin API
  (`apiVersion: 1`) with a CSV example formatter under `examples/formatters`.
- `push` command: Qdrant vector push (v1) with a configurable embedding source
  (OpenAI, Ollama, or a bring-your-own embeddings file).
- Three interfaces: the interactive TUI (`t-pull`), the no-TTY CLI (`t-pull-cli`) with stable exit
  codes and JSON progress logs, and a stdio MCP server (`t-pull-mcp`) that can search existing
  exports and start Telegram export or Qdrant push background jobs, with a `--read-only` mode.
- Named profiles, a private config directory, and an opt-in fast fetch mode.
- Docker: multi-arch (amd64/arm64) image running the CLI as non-root UID 10001, plus a
  `docker-compose.example.yml`.
- CI: test suite, production dependency audit gate, Docker image build with a non-root check and
  a 300 MB size budget; Dependabot for npm, GitHub Actions and Docker.
- Release workflow on `v*` tags: `npm pack --dry-run` sanity check, multi-arch GHCR image and a
  GitHub Release with notes from this changelog plus the image digest.
- `CHANGELOG.md`, `SECURITY.md` and issue templates.
