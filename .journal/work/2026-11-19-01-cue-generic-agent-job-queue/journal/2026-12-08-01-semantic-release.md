---
id: ent_01a2551d-4ffa-79a4-9d1b-1fe8211964a6
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 12
title: "Releases switched to semantic-release with djournal's policy; bin launchers keep npm from dropping cue/cued"
summary: "Replaced the tag-triggered release with semantic-release on pushes to main, using djournal's conventional-commit policy ported to ESM, a PR-title check, a RELEASE_ENABLED switch and a manual dry run; publishing goes from packages/cli via trusted publishing. A publish dry run showed npm stripping the bins when the bundle is not built, fixed with committed bin launchers; 134/134 tests and smoke from a clean npm ci pass."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-08T10:05:14.196Z"
updatedAt: "2026-12-08T10:05:14.196Z"
source: manual
metadata:
  codeReferences:
    - path: release.config.mjs
      relation: changes
    - path: scripts/release/
      kind: directory
      relation: changes
    - path: .github/workflows/release.yml
      relation: changes
    - path: .github/workflows/ci.yml
      relation: changes
    - path: packages/cli/bin/
      kind: directory
      relation: changes
    - path: packages/cli/package.json
      relation: changes
    - path: scripts/smoke-pack.sh
      relation: changes
    - path: README.md
      relation: changes
links:
  - id: lnk_01a2551d-501a-7129-b31c-d7f4b045c149
    fromEntryId: ent_01a2551d-4ffa-79a4-9d1b-1fe8211964a6
    toEntryId: ent_01a25248-3b29-71a8-a0f7-7c44f97b2b43
    relation: references
    createdAt: "2026-12-08T10:05:14.196Z"
    targetPath: 2026-12-07-03-npm-release-setup.md
  - id: lnk_01a2551d-5039-7ea1-aef0-2056313e3b1e
    fromEntryId: ent_01a2551d-4ffa-79a4-9d1b-1fe8211964a6
    toEntryId: ent_01a25242-de59-754c-bde5-7baaea2cd037
    relation: references
    createdAt: "2026-12-08T10:05:14.196Z"
    targetPath: 2026-12-07-02-plan-npm-release.md
---

# Entry 12: semantic-release

## Project Timeline

- Entries 1-4: milestone plan, M0 scaffold, M1 single node (PR #1).
- Entries 5-6: M3 plan and completion (PR #2); M2 dropped.
- Entries 7-8: `cue stats`, wait reasons, M4 (PR #3).
- Entry 9: CI enabled, djournal 0.15.1, ctx-engineering namespace, CLI renamed, repo moved.
- Entries 10-11: npm release plan and setup (bundled cue + cued, smoke test, tag-triggered publishing).
- Entry 12 (this): releases switched to semantic-release; entry 11's tag-based release steps are replaced.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| Package `@ctx-engineering/cue` (bins via `packages/cli/bin/*.js` launchers) | working locally; not published |
| Release policy + analyzer + PR-title check (`scripts/release/`) | unit tested (5 tests) |
| `release.yml` (semantic-release on push to main, `RELEASE_ENABLED`, manual dry run) | committed; never run |
| CI (title check, Node 22/24 check, bundle, smoke) | committed; never run |
| Branch `ci-workflow` | 13 commits, not pushed |

## Work Done This Session

### semantic-release, modelled on djournal

The user asked for the setup djournal uses (`/root/wrk/jrnl`: semantic-release 25.0.3, custom
analyzer, `RELEASE_ENABLED` gate, `workflow_dispatch` dry run, OIDC publishing). djournal 0.15.1 on
npm shows `trustedPublisher: github` and SLSA provenance, so that setup is proven. Ported to ESM
(cue's root package is `"type": "module"`) as `scripts/release/policy.mjs`, `analyze.mjs` and
`check-pr-title.mjs`, with a vitest port of djournal's tests in `scripts/release/policy.test.ts`.
One change from djournal: scopes may contain commas, because cue uses `feat(core,store,daemon,cli): ...`.
Policy: every commit is conventional; `feat` gives minor, other types patch, breaking gives
minor while 0.x and major from 1.0.
`release.config.mjs`: branch `main`, tag `v${version}`, the npm plugin with
`pkgRoot: packages/cli`, and the github plugin without comments or labels.
`release.yml`: push to main and `workflow_dispatch`; it runs check, bundle and smoke, then
`npm run release` (`--dry-run` on dispatch). `registry-url` is back in setup-node to mirror
djournal. CI gained a `title` job.

### Bin launchers

`npm publish <abs path>/packages/cli --dry-run` (what the npm plugin runs) on a tree without
`bundle/` warned "No bin file found" and auto-corrected the manifest, which drops the bins,
because npm reads package.json before `prepack` builds the bundle. Fix: committed
`packages/cli/bin/cue.js` and `cued.js` that `import "../bundle/<name>.js"`. After the fix the
same dry run has 0 warnings, and prepack bundled version 0.1.1 as set by `npm version`. The
smoke test's tarball allow-list now includes `bin/`.

### README

Release section rewritten. The one-time order matters: merge with squash, then publish 0.1.0 by
hand from `main` and tag that `main` commit `v0.1.0`. A tag on a branch commit is unreachable
after the squash, so the first automated release would be 1.0.0. Then the trusted publisher, the
manual dry run and `RELEASE_ENABLED=true`, all within 2 days.

## Decisions

- Adopted semantic-release with djournal's policy at the user's request; every push to `main`
  releases, including `docs` and `chore` (patch), once `RELEASE_ENABLED` is on.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm ci && npm run check` (Node 22, no bundle) | pass | 17 files, 134/134 |
| `npm run smoke` | pass | from a clean bundle after `npm ci` |
| `npm publish <abs>/packages/cli --dry-run` after `npm version 0.1.1` | pass | 0 warnings; bins kept; bundle reports 0.1.1 (version reverted afterwards) |
| `semantic-release --dry-run` (analyzer + notes only) | partial | the plugin loaded; it stopped at "release branches are invalid" because `ci-workflow` is not on GitHub |
| Branch commits through `check-pr-title` | pass | all valid |
| GitHub Actions | not run | not pushed |

## Open Questions / Blockers

- The repo allows merge commits and rebase merges, and the squash title is `COMMIT_OR_PR_TITLE`.
  It needs squash-only with `PR_TITLE` (pending the user's approval).
- The SSH push of workflow files is untested.
- The manual dry run probably fails npm auth until the trusted publisher exists.

## Next Steps

1. Push `ci-workflow`, open a PR with a conventional title, set squash-only with PR titles, merge.
2. From `main`: publish 0.1.0 by hand, tag `v0.1.0`, install on the test machine.
3. Next release: trusted publisher, manual dry run, `RELEASE_ENABLED=true`, merge.
4. M5 plan on the other machine.

## Commits This Session

- `2130dc1` ci(release): release with semantic-release on every push to main
- `e53ecd1` build: refresh the lockfile for the cli bin launchers
- `906e1ca` docs(release): publish and tag 0.1.0 from main after the squash merge
