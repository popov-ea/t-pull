# Task 01 — Dependency security and automated updates

- Priority: P0 · Size: S · Depends on: none
- Status: todo

## Context

At baseline, `npm audit --omit=dev` reports two production-dependency advisories:

- `ws` 8.0.0–8.23.3 — **high** (multiple DoS advisories: retained backing buffers, uncaught
  TypeError on frames, unaborted decompression, event-loop blocking). It is transitive (check
  `npm ls ws` — most likely under `teleproto`).
- `hono` < 4.13.26 — low (Host header/path confusion in AWS Lambda adapter). Transitive via
  `@modelcontextprotocol/sdk`.

Both have `npm audit fix` available at baseline. There is no Dependabot/Renovate config and no
audit step in CI, so advisories will silently accumulate.

Relevant files:

- `package.json`, `package-lock.json`
- `.github/workflows/ci.yml`
- `docs/development.md`

## Goal

Remove the known advisories from production dependencies and make future dependency drift visible
and actionable.

## Non-goals

- No major-version upgrades of `better-sqlite3`, `teleproto`, `@modelcontextprotocol/sdk`,
  `ink`, `react` or `zod` unless `npm audit fix` requires it; if an upgrade is unavoidable, keep
  it minimal and note it in the PR.
- No pnpm/yarn migration; stay on npm.

## Required changes

1. Run `npm audit --omit=dev` and `npm ls ws hono` to record the dependency chains. Try
   `npm audit fix` (without `--force`). If `npm audit fix` cannot resolve without `--force`,
   update the direct parent dependency within its current semver range, or add npm `overrides`
   for the vulnerable transitive package(s) pinned to a patched version.
2. Re-run `npm audit --omit=dev` and confirm **0 vulnerabilities**. Also run `npm audit` (including
   dev deps) and report any remaining dev-only findings in the PR.
3. Run the full suite: dependency bumps in `teleproto`/`ws` can affect mocked Telegram behavior
   in `test/*.test.mjs`. Fix tests only if the client API genuinely changed; do not weaken tests.
4. Add dependency automation:
   - Add `.github/dependabot.yml` for `npm` (weekly, grouped minor/patch) and `github-actions`
     and `docker` ecosystems. Or a Renovate config with equivalent coverage. Pick one and
     document the choice in the PR.
5. Add a CI audit step to `.github/workflows/ci.yml`:
   - Run `npm audit --omit=dev --audit-level=high` (or `moderate` if the team agrees) after
     `npm ci` in the `test` job. It should fail the job on production vulnerabilities.
   - Do not gate on dev dependencies in CI.
6. Mention the Dependency updates/security process briefly in `docs/development.md`
   ("Tests and CI" or "Security" section): Dependabot/Renovate + production audit gate.

## Acceptance criteria

- [ ] `npm audit --omit=dev` exits 0 (0 vulnerabilities).
- [ ] `npm ls ws hono` (or replacements) shows patched versions and no invalid peers.
- [ ] CI fails if a high-severity production advisory is introduced (verify by reasoning about
      the command or with a temporary local run; do not leave a failing check committed).
- [ ] Dependabot or Renovate config exists and covers npm, GitHub Actions and Docker.
- [ ] `docs/development.md` mentions the update/audit process.
- [ ] `npm ci && npm test` passes 341+ tests.

## Verification commands

```bash
npm ci
npm audit --omit=dev
npm audit --omit=dev --audit-level=high
npm ls ws hono
npm test
```

## Risks / notes

- `ws` may be a hard transitive dependency of `teleproto`; an override is acceptable if the
  patched `ws` is semver-compatible and the Telegram test suite passes. Note the override and
  its remove-by date in the PR.
- Do not commit `package-lock.json` changes for unrelated packages; keep the diff to the fix and
  the parent bumps.
- If `npm audit fix` rewrites many unrelated lock entries, revert and use `overrides` instead.
