# Task 06 — Docs and metadata sync

- Priority: P2 · Size: S · Depends on: 04
- Status: todo

## Context

Documentation is strong overall but has hardcoded numbers and contradictory release statements:

- `docs/development.md` line 13: hardcodes "341 tests at the time of writing".
- `docs/limitations.md` line 15 / `README.md` line 236: "no npm, Homebrew, SEA or published GHCR
  release yet" — may become false after task 04, and duplicates the "Limitations" section that
  already appears in README.
- `docs/docker.md` lines 147–150: says the repository is not distributed as an npm package and
  that no GHCR image exists yet; repeats what the release workflow does.
- `package.json` version/commit message mismatch ("v2.0" commit vs `0.3.0`) is handled in task 04.
- Module/feature counts and behavior descriptions in README tables can drift as tasks 01–10 land
  (e.g., MCP flags in task 02, MCP job persistence in task 03, push deletion sync in task 08).
- The `spec/` folder (this task pack) is new; consider whether to keep it in repo docs index or
  ignore it in publication (task 04 `files` allowlist).

## Goal

Make docs self-consistent, resistant to drift, and accurate for the released state.

## Non-goals

- Do not rewrite guides wholesale; this is targeted synchronization.
- Do not move the docs site or change link structure.
- Do not duplicate facts across README and `docs/` when a link works better.

## Required changes

1. **Remove brittle counts.** Replace "341 tests at the time of writing" with a non-numeric
   statement or a command (`npm test` reports the current count). Search all docs for other
   hardcoded counts/versions that will rot (`grep -rnE '[0-9]+ tests|0\.3\.0|v1|v2\.0' docs README.md`).
2. **Single source for release status.** After task 04, state the actual distribution status in
   one place (`README.md` install/quick start or `docs/install.md` / `docs/docker.md`) and link
   from others. Ensure `docs/limitations.md` and README limitations agree (README's "Limitations"
   section should stay brief and link to `docs/limitations.md`).
3. **Reflect implemented task changes.** When merging after tasks 02/03/04/08/10, update:
   - `docs/mcp.md`: new flags, tool schema restrictions, job persistence/restart semantics;
   - `docs/limitations.md`: remove solved limits (job loss, push deletions if 08 is done, channel
     listing if 10 is done);
   - `docs/vector-push.md`: deletion sync behavior if 08 is done;
   - `docs/incremental-resume.md`: chunked incremental if 09 is done;
   - README feature tables / comparison table if behavior changed.
4. **Cross-link check.** Verify every relative link in `README.md` and `docs/*.md` resolves
   (simple script or grep check; report result in PR). Fix broken links.
5. **License/copyright.** Confirm `LICENSE`, README license section and `package.json` license
   agree (MIT, 2026 contributors). Check `Dockerfile` label text matches current project
   description (TUI/CLI/MCP) — coordinate with task 04 if not already changed.
6. **Docs index for spec.** Add a line in `docs/development.md` (or README contributing area)
   noting where task handoffs live (`spec/tasks/`) if the maintainer wants them discoverable;
   ensure `npm pack` excludes `spec/` (task 04) unless intentionally shipped.

## Acceptance criteria

- [ ] `grep` finds no stale test counts/version claims or "no release yet" statements that
      contradict reality.
- [ ] README and `docs/` agree on distribution, MCP limits and any limits changed by landed tasks.
- [ ] All relative markdown links resolve.
- [ ] `npm ci && npm test` passes; no behavior changes in this task.

## Verification commands

```bash
npm ci && npm test
grep -rnE '[0-9]+ tests|0\.3\.0|no (npm|published GHCR|release)|v2\.0' README.md docs package.json
# optional link check:
node -e 'const fs=require("fs"),p=require("path"); const files=["README.md",...fs.readdirSync("docs").filter(f=>f.endsWith(".md")).map(f=>"docs/"+f)]; let bad=0; for(const f of files){const t=fs.readFileSync(f,"utf8"); for(const m of t.matchAll(/\]\(([^)#]+\.md)(#[^)]*)?\)/g)){const target=p.resolve(p.dirname(f),m[1]); if(!fs.existsSync(target)){console.log(f,"->",m[1]); bad++;}}} process.exit(bad?1:0)'
```

## Risks / notes

- Docs-only PRs should still run CI. If this task is done before task 04, record the expected
  post-release wording in the PR and coordinate; better to land after 04.
- Keep the tone of existing docs: direct, factual, explicit about limits.
