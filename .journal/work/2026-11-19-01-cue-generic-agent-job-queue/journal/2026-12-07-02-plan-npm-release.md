---
id: ent_01a25242-de59-754c-bde5-7baaea2cd037
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: plan
entryNumber: 10
title: "Plan: publish @ctx-engineering/cue to npm (bundled cue + cued, tag-triggered trusted publishing)"
summary: "Plans making @ctx-engineering/cue installable from npm: an esbuild bundle that inlines the private @cue/* packages and ships both cue and cued, a packed-tarball smoke test in CI, and a tag-triggered release workflow using npm trusted publishing. The first version is published by hand because npm trust needs an existing package."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-07T20:47:23.832Z"
updatedAt: "2026-12-07T20:47:23.832Z"
source: manual
links:
  - id: lnk_01a25242-de72-7159-913a-94d32af6b670
    fromEntryId: ent_01a25242-de59-754c-bde5-7baaea2cd037
    toEntryId: ent_01a25237-778e-76a1-a24f-57a512712294
    relation: references
    createdAt: "2026-12-07T20:47:23.832Z"
    targetPath: ../decisions/2026-12-07-01-decision-ctx-engineering-namespace.md
  - id: lnk_01a25242-de8e-71d6-8a98-84ed04025ab3
    fromEntryId: ent_01a25242-de59-754c-bde5-7baaea2cd037
    toEntryId: ent_01a2522b-08d4-76cb-bae8-1b4680c29b96
    relation: references
    createdAt: "2026-12-07T20:47:23.832Z"
    targetPath: 2026-12-07-01-ci-enabled-new-machine-setup.md
---

# Entry 10: Plan - npm release of @ctx-engineering/cue

## Project Timeline

- Entries 1-4: milestone plan, M0 scaffold, M1 single node (PR #1).
- Entries 5-6: M3 plan and completion (PR #2); M2 dropped.
- Entries 7-8: `cue stats`, wait reasons, M4 (PR #3).
- Entry 9: CI enabled, djournal 0.15.1, ctx-engineering namespace, CLI renamed, repo moved.
- Entry 10 (this): plan for publishing `@ctx-engineering/cue` to npm.

## Feature Overview

### Problem Statement

The user wants to `npm i -g @ctx-engineering/cue` on a test machine. Today the package is
`private`, version `0.0.0`, and depends on five private `@cue/*` workspace packages. `cued`
lives in `@cue/daemon`. Nothing publishes.

### Goals

- One npm package that provides both `cue` and `cued`.
- A CI check that installs the packed tarball and runs both binaries.
- Tag-triggered releases (`v*`) through npm trusted publishing (OIDC), with provenance.
- `cue --version`.

### Non-Goals

- Publishing the internal packages, a library API, changesets, or automated version bumps.

## Current State Analysis

### Relevant Existing Code

- `packages/cli/package.json`: bin `cue` to `./dist/cue.js`; deps `@cue/core`, `@cue/daemon`, `libeam`.
- `packages/daemon/src/cued.ts`, `packages/cli/src/cue.ts`: entrypoints with `#!/usr/bin/env node`.
- Third-party runtime deps: `libeam` 0.3.0 (which pulls `zeromq`, a native module), `zod` ^4.1.12, `yaml` ^2.8.1.
- No runtime asset paths (`import.meta.url`, `__dirname`) in `packages/*/src`.
- The e2e tests run `packages/*/dist/*.js` (`packages/cli/test/support.ts:9-10`).

### Patterns to Follow

- Check commands run from the root (`npm run check`); the CI matrix is Node 22 and 24.

## Proposed Design

### Architecture

`tsc -b` stays as is. A new bundle step runs esbuild over the built `packages/cli/dist/cue.js`
and `packages/daemon/dist/cued.js` into `packages/cli/bundle/`. It inlines `@cue/*` and keeps
`libeam`, `zod` and `yaml` external as real dependencies. The published package's `bin` points
at `bundle/`.

### Modified / New Components

- `packages/cli/package.json`: drop `private`; version `0.1.0`; description, repository
  (`git+https://github.com/ctx-engineering/cue.git`, directory `packages/cli`), engines,
  `files`, `bin` {cue, cued}, `publishConfig.access: public`, deps `libeam`/`zod`/`yaml`,
  `@cue/*` moved to devDependencies; no `exports`.
- `packages/cli/scripts/bundle.mjs`: esbuild; injects the version.
- `packages/cli/README.md`, `packages/cli/LICENSE`.
- `scripts/smoke-pack.sh`: `npm pack`, install into a temporary prefix, run `cue --version`,
  `cue help`, and `cued` against a minimal config until it reports "up".
- `.github/workflows/ci.yml`: bundle and smoke steps.
- `.github/workflows/release.yml`: on `v*` tags, Node 24 with npm >= 11.5.1, `npm ci`, check,
  check that the tag matches the version, bundle, smoke, `npm publish -w packages/cli`
  (OIDC, provenance automatic for a public repo), GitHub Release.
- Root `devDependencies`: `esbuild` (currently only transitive).

## Implementation Plan

1. Package metadata, bundle script, `--version`. Checkpoint: `node packages/cli/bundle/cue.js --version`.
2. Smoke script. Checkpoint: passes locally on Node 22 and 24.
3. CI and release workflows, plus a README release section.
4. Bootstrap (user, by hand, because `npm trust` needs an existing package): publish 0.1.0
   locally from the smoke-tested tarball, configure the trusted publisher (file `release.yml`,
   repo `ctx-engineering/cue`, allow `npm publish`), then release later versions by tag.

## Testing Strategy

`npm run check` stays green; the tarball smoke test runs in CI on both Node versions and
before every publish.

## Edge Cases and Error Handling

- `zeromq` prebuilds: an install on an unusual platform could compile from source.
- Trusted publisher configs created after 2026-09-03 default to stage-only, so every publish
  would wait for 2FA approval unless direct `npm publish` is ticked.
- A new trusted publisher config expires if unused for 2 days.

## Open Questions

- Whether `cued` should ship separately later; not needed now.

## Next Steps

1. Implement phases 1-3 on `ci-workflow`.
2. The user does the phase 4 bootstrap.
