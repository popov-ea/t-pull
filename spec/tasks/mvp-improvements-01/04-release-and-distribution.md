# Task 04 — Release, version and distribution

- Priority: P1 · Size: M · Depends on: 01
- Status: todo

## Context

The project is usable only from a checkout or a locally built image:

- `package.json` has `"private": true`, version `0.3.0`, but declares `exports` (`.` and
  `./formatter`), `bin` (`t-pull`, `t-pull-cli`, `t-pull-mcp`) and `engines: node >=20`. So the
  packaging metadata is ready for distribution but distribution is disabled.
- `package.json` `files` field is absent, so an npm publish would include tests, docs, schema and
  test fixtures unless trimmed (or rely on `.npmignore`).
- `.github/workflows/release.yml` builds and pushes multi-arch GHCR images on `v*` tags, but the
  repository has **no tags and no releases**. The workflow does not create GitHub Release notes
  and does not publish to npm.
- Docs disagree: `docs/limitations.md` line 15 and `README.md` line 236 say there is no published
  GHCR/npm release; `docs/docker.md` lines 147–150 say `.github/workflows/release.yml` publishes
  an image and that no image/tag exists yet.
- Commit `e127c02` is titled "v2.0: presets, plugin API, vector push, fast mode" while the
  package version is `0.3.0`; docs refer to "v1" contracts (plugin API version 1, push v1). The
  project needs one coherent version story.
- There is no `CHANGELOG.md`, no GitHub Release notes, no `SECURITY.md`, no issue/PR templates.

## Goal

Make the project actually shippable and give the version story a single source of truth.

## Non-goals

- Do not publish secrets or force-push tags; if credentials/registry permissions are missing in
  the agent environment, prepare everything so the maintainer can run one command and document
  it (do not mark the task done by guessing publish succeeded).
- No Homebrew/SEA binaries in this task; mention them as future work.
- Do not rewrite history or rename the repo.

## Required changes

1. **Decide and record the version.** Choose a release version consistent with the feature set
   (likely `0.4.0` or `1.0.0` — confirm with maintainer in the PR; do not keep a commit claiming
   v2.0 while package says 0.3.0). Update `package.json` version, and if you add npm packaging
   add a `files` allowlist (`dist`, `README.md`, `LICENSE`, `docs`, `schema` if users need it,
   `examples/formatters`; exclude `src`, `test`, `.github`, `Dockerfile` and dev files unless
   needed). Verify with `npm pack --dry-run` what ships.
2. **npm publishability (decision point).** If the maintainer wants npm distribution:
   - remove `"private": true` (or set `publishConfig.access` if needed), ensure `bin` targets
     exist after build and are executable in the tarball (check `dist/cli.js`, `dist/headless.js`,
     `dist/mcp.js` shebangs and `chmod`), ensure `prepare`/`prepack` work from a clean clone, and
     add a publish job to release workflow triggered on `v*` tags using `NPM_TOKEN` secret
     (`--provenance` with trusted publishing preferred if available). Add a `npm pack --dry-run`
     smoke test in CI. If npm publication is not desired, keep `private: true`, say so in docs,
     and skip the publish job; still verify `npm pack --dry-run` metadata sane.
3. **GHCR release workflow.**
   - Tagging `v*` should produce a GitHub Release with notes from `CHANGELOG.md` (or generated
     notes) and the image digest. Add `permissions: contents: write` only to the job that needs
     it (keep top-level minimal; current `contents: read`, `packages: write`).
   - Make the Docker image labels/description match reality (Dockerfile label currently says
     "Telegram group exporter with a headless CLI" — mention TUI/CLI/MCP if appropriate).
   - Consider adding `docker/metadata-action` tag rules already present; keep.
4. **CHANGELOG.** Add `CHANGELOG.md` (Keep a Changelog style) with an `Unreleased` section and the
   chosen release entry summarizing implemented features (TOON/JSONL/Markdown/SQLite, chunking,
   threading, resume, incremental, redaction, media, presets, plugins, Qdrant push, TUI, CLI,
   MCP server with background jobs, Docker, CI). Keep it factual; do not invent dates beyond the
   release date.
5. **Release checklist doc.** Add a short "Releasing" section to `docs/development.md` (bump
   version, update CHANGELOG, `git tag vX.Y.Z && git push --tags`, what the workflow publishes).
6. **OSS files (small).** Add `SECURITY.md` pointing to GitHub Security Advisories (same content
   as `docs/development.md#security`), and optionally `.github/ISSUE_TEMPLATE/` bug/feature
   templates warning not to paste sessions, API hashes, chat exports, redaction maps or keys.
7. **Docs sync.** Fix contradictions in `docs/limitations.md`, `README.md` and `docs/docker.md`
   once publication status is known. (Task 06 does a broader sync; avoid conflicting edits by
   touching only release/distribution lines here.)

## Acceptance criteria

- [ ] `package.json` version has one coherent value; commit history claim "v2.0" vs package
      version is resolved or explained in CHANGELOG/PR.
- [ ] `npm pack --dry-run` includes only intended files and contains working `dist` entry points
      (report the file list in the PR).
- [ ] If publishing to npm: release workflow has a working, documented publish job gated by tag
      and secret; otherwise `private: true` is explicitly documented as intentional.
- [ ] Release workflow creates a GitHub Release with notes on `v*` tags (or a documented maintainer
      step if the token cannot create releases from Actions in this repo).
- [ ] `CHANGELOG.md`, `SECURITY.md`, release checklist exist.
- [ ] `npm ci && npm test` and Docker CI steps still pass.

## Verification commands

```bash
npm ci && npm test
npm pack --dry-run
docker build -t t-pull:check .
docker run --rm t-pull:check --version
```

## Risks / notes

- Native `better-sqlite3` works from npm via prebuilds; verify the packed tarball still runs
  `node dist/headless.js --version` and `node dist/mcp.js --version` after installing in a temp
  directory.
- Publishing is irreversible once a version exists on npm; if you lack credentials, prepare the
  workflow and leave the tag/publish to the maintainer, clearly stating what remains.
- Do not bump plugin API version (`apiVersion: 1`) or state schema in this task.
