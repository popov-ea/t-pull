# Task 05 — Quality gates and CI matrix

- Priority: P1 · Size: S–M · Depends on: none
- Status: todo

## Context

CI (`.github/workflows/ci.yml`) runs on `ubuntu-latest`, Node 20 only:

- `npm ci` + `npm test` (which is `npm run build && node --test test/*.test.mjs`);
- Docker build + smoke tests + 300 MB size budget.

There is no lint/format tooling, no coverage measurement, no `tsc --noEmit` check beyond the
build, and no matrix for newer Node LTS versions or other OSes. Source imports use `.js`
extensions consistently, but there is no automated style enforcement. `tsconfig.json` has
`strict: true`; there are zero `any`/`@ts-ignore` in `src/`.

## Goal

Add fast, enforceable quality gates without making the build brittle or slowing CI excessively.

## Non-goals

- Do not reformat the entire codebase opportunistically; keep formatting changes minimal and
  isolated in the PR if a formatter is introduced (configure it, do not churn every line unless
  the maintainer accepts a dedicated format commit).
- Do not enforce a coverage percentage that fails on existing code without an agreed baseline;
  start with measurement/reporting + a low floor or no fail threshold.

## Required changes

1. **Linting.** Add ESLint (flat config, TypeScript ESLint) `eslint.config.js` with sensible
   rules: recommended + type-aware subset, forbid `any`/`@ts-ignore` (the code is already clean),
   no-floating-promises, no-explicit-any, consistent imports, etc. Add `"lint": "eslint ."` and
   include `node_modules`, `dist`, `test/golden` in ignores. Fix any pre-existing violations
   (expected few/none) rather than disabling rules globally; document justified exceptions
   inline.
   Decide on Prettier: either add `prettier --check .` with a config matching current style and
   accept the diff (or only include it in docs/format script), or state in the PR why formatting
   is left out. If adding Prettier, add `"format": "prettier --write ."` and run `--check` in CI.
2. **Typecheck script.** Add `"typecheck": "tsc --noEmit"` (build still compiles to `dist`).
3. **Coverage.** Add a coverage command using Node's built-in coverage (`node --test
   --experimental-test-coverage test/*.test.mjs` on Node 20+; check exact flag, `--test-coverage-*`
   may require a newer Node — use `c8` if built-in lacks needed reporting) as `"test:coverage"`.
   In CI, produce a coverage summary (job summary or artifact) and set a modest threshold slightly
   below current measured coverage, or at least report it without failing first. Document the
   command in `docs/development.md`.
4. **CI matrix.** Extend the test job to Node 20 and 22 (and 24 if available/appropriate) on
   Ubuntu; optionally add a single smoke (build + test) on macOS and Windows with
   `fail-fast: false`. Keep Docker job on one runner. Cache `~/.npm` as already configured.
5. **CI steps.** Run `npm run typecheck`, `npm run lint`, `npm test` (and coverage) and, once task
   01 lands, the production audit gate. Consider splitting into jobs or steps for clear failures.
6. **Tests/scripts.** Ensure `npm test` stays the single developer entrypoint (build + tests),
   and document the new scripts in `docs/development.md` ("Tests and CI") and CONTRIBUTING if
   useful. Do not break `npm ci`'s `prepare` build.

## Acceptance criteria

- [ ] `npm run lint` and `npm run typecheck` exist, pass on the current tree, and run in CI.
- [ ] Coverage command works and its output is visible in CI (summary or artifact); threshold
      decision documented.
- [ ] Test job runs at least Node 20 and 22; matrix result is green.
- [ ] `docs/development.md` lists the checks developers should run.
- [ ] `npm ci && npm test` still passes; no golden output changes.
- [ ] No existing quality gate disabled or weakened.

## Verification commands

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run test:coverage
```

## Risks / notes

- Native `better-sqlite3` prebuilds exist for Node 20/22/24 on the target OSes; if a matrix cell
  needs build tools on Windows, either install them in CI or limit Windows to Node 20 with a note.
- Keep new devDependencies out of production (`dependencies` untouched).
- If ESLint's type-aware rules are slow, scope them to `src/**` and keep tests in a lighter
  config.
