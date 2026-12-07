---
id: ent_01a25248-3b29-71a8-a0f7-7c44f97b2b43
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 11
title: "npm release setup for @ctx-engineering/cue: bundled cue + cued, tarball smoke test, tag-triggered trusted publishing"
summary: "Implemented plan entry 10 on ci-workflow: @ctx-engineering/cue 0.1.0 bundles the private @cue/* packages with esbuild and ships cue and cued, a smoke test installs the packed tarball and runs a job, and release.yml publishes on v* tags through npm trusted publishing. Check 129/129 and smoke pass on Node 22 and 24; nothing is pushed or published yet."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-07T20:53:15.268Z"
updatedAt: "2026-12-07T20:53:15.268Z"
source: manual
metadata:
  codeReferences:
    - path: packages/cli/package.json
      relation: changes
    - path: packages/cli/scripts/bundle.mjs
      relation: changes
    - path: scripts/smoke-pack.sh
      relation: changes
    - path: .github/workflows/release.yml
      relation: changes
    - path: .github/workflows/ci.yml
      relation: changes
    - path: packages/core/src/version.ts
      relation: changes
    - path: packages/cli/src/commands.ts
      relation: changes
    - path: packages/daemon/src/cued.ts
      relation: changes
    - path: README.md
      relation: changes
links:
  - id: lnk_01a25248-3b44-74b0-8f98-91b2e5e31f8b
    fromEntryId: ent_01a25248-3b29-71a8-a0f7-7c44f97b2b43
    toEntryId: ent_01a25242-de59-754c-bde5-7baaea2cd037
    relation: references
    createdAt: "2026-12-07T20:53:15.268Z"
    targetPath: 2026-12-07-02-plan-npm-release.md
  - id: lnk_01a25248-3b65-71a9-9828-2fad0f2760b3
    fromEntryId: ent_01a25248-3b29-71a8-a0f7-7c44f97b2b43
    toEntryId: ent_01a25237-778e-76a1-a24f-57a512712294
    relation: references
    createdAt: "2026-12-07T20:53:15.268Z"
    targetPath: ../decisions/2026-12-07-01-decision-ctx-engineering-namespace.md
---

# Entry 11: npm release setup

## Project Timeline

- Entries 1-4: milestone plan, M0 scaffold, M1 single node (PR #1).
- Entries 5-6: M3 plan and completion (PR #2); M2 dropped.
- Entries 7-8: `cue stats`, wait reasons, M4 (PR #3).
- Entry 9: CI enabled, djournal 0.15.1, ctx-engineering namespace, CLI renamed, repo moved.
- Entry 10: plan for publishing `@ctx-engineering/cue` to npm.
- Entry 11 (this): plan 10 implemented; first publish and push pending.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| `@ctx-engineering/cue` 0.1.0 package (bins `cue`, `cued`) | working locally; not published |
| Bundle (`npm run bundle`, also run on `prepack`) | working; imports only node builtins, `libeam`, `zod`, `yaml` |
| Tarball smoke test (`npm run smoke`) | passes on Node 22 and 24 |
| CI with bundle + smoke | committed; never run on GitHub |
| `release.yml` (tag `v*`, OIDC, provenance, GitHub Release) | committed; needs the push, a manual first publish and trusted-publisher setup |

## Work Done This Session

### Package and bundle

`packages/cli/package.json` is now public at version 0.1.0, with repository
`git+https://github.com/ctx-engineering/cue.git` (directory `packages/cli`), engines
`>=22.13`, and `files` limited to bundle, README and LICENSE. `bin` points at `bundle/cue.js` and
`bundle/cued.js`. Dependencies are `libeam` 0.3.0, `zod` and `yaml`; `@cue/core` and
`@cue/daemon` moved to devDependencies. `exports` was removed: it is a CLI-only package.
`scripts/bundle.mjs` runs esbuild over the tsc output (`packages/cli/dist/cue.js`,
`packages/daemon/dist/cued.js`), injects `__CUE_VERSION__`, and fails if the bundle imports
anything undeclared. `prepack` runs the root build and then the bundle, so a manual publish
cannot ship stale files. Root `esbuild` devDependency; `bundle/` is gitignored and not linted.

### Version flag

`@cue/core` exports `VERSION` (`0.0.0-dev` in workspace builds). `cue --version|-v|version`
and `cued --version|-v` print it. A parse test was added in `packages/cli/test/commands.test.ts`.

### Smoke test and workflows

`scripts/smoke-pack.sh` packs the workspace, checks the tarball holds only the expected files,
`npm install -g`s it into a scratch prefix (dependencies from the registry), checks both
`--version` outputs, starts the installed `cued` with a fake-harness pool, and checks that a job
submitted with the installed `cue` succeeds. CI now runs bundle and smoke after the tests.
`release.yml`: on `v*` tags; permissions `contents: write`, `id-token: write`; Node 24 plus
npm `^11.5.1`; checks that the tag matches the package version; `npm ci`, check, bundle,
smoke, `npm publish -w @ctx-engineering/cue`, `gh release create`. `registry-url` is left out of
setup-node so no placeholder token sits in front of OIDC.

### README

Install from npm; a release section covering the bundle, smoke test, tag releases, and the
one-time manual first publish. The trusted-publisher step is placed at the next release,
because a new configuration expires after 2 days unused.

## Key Implementation Details

- npm facts (docs.npmjs.com trusted-publishers and npm-trust, read 2026-12-07):
  - `npm trust` needs an existing package and npm >= 11.15; trusted publishing needs npm
    >= 11.5.1.
  - Configurations created after 2026-09-03 default to stage-only (2FA approval for each
    publish), so `npm publish` must be allowed explicitly.
  - Provenance is automatic for a public repo and package.
- This machine has npm 10.9.8 (Node 22) and 11.13.0 (Node 24), both too old for `npm trust`.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm run check` (Node 22) | pass | 16 files, 129/129 |
| `npm run smoke` (Node 22) | pass | also after `npm ci`, and with `bundle/` deleted first (prepack) |
| `npm run smoke` (Node 24.16.0) | pass | |
| GitHub Actions (ci, release) | not run | branch not pushed |
| npm publish | not done | user's npm account; manual first publish |

## Open Questions / Blockers

- Whether the SSH push of two workflow files succeeds without the `workflow` token scope.

## Next Steps

1. User: `npm login`, `npm ci && npm run smoke`, `npm publish -w @ctx-engineering/cue` (0.1.0),
   then `npm i -g @ctx-engineering/cue` on the test machine.
2. Push `ci-workflow`, open the PR, watch CI on Node 22 and 24, merge.
3. Next release: bump to 0.1.1, configure the trusted publisher (npm >= 11.15 or the website,
   allow `npm publish`), push `v0.1.1` within 2 days.
4. M5 plan on the other machine.

## Commits This Session

- `0937999` build(release): publish @ctx-engineering/cue to npm with cue and cued bundled
- `424f539` build(release): rebuild and re-bundle on prepack; split the first-publish and trusted-publisher steps
