---
id: ent_01a255af-6d02-7fd5-bbb4-61ec70655e2b
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: status
entryNumber: 15
title: "@ctx-engineering/cue 0.1.0 published by hand, v0.1.0 tagged, automated releases enabled"
summary: "After PR #10 merged as 316902f, 0.1.0 was published from a pre-packed tarball with npm 11 (the account's passkey 2FA needs npm 11's browser flow in an interactive terminal) and v0.1.0 was tagged on 316902f. The registry briefly showed a 0.0.0-stage stub while it processed the upload. The trusted publisher was then configured, the dry run passed its OIDC check, and RELEASE_ENABLED is true."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-08T12:44:49.796Z"
updatedAt: "2026-12-08T12:51:00.000Z"
source: manual
links:
  - id: lnk_01a255af-6d04-7e5b-a417-56e2110fe409
    fromEntryId: ent_01a255af-6d02-7fd5-bbb4-61ec70655e2b
    toEntryId: ent_01a2555c-c5b8-71e8-afa9-0d1f25f92cfb
    relation: references
    createdAt: "2026-12-08T12:44:49.796Z"
    targetPath: 2026-12-08-03-fix-ratelimit-requeue-race.md
---

# Entry 15: First npm release, 0.1.0

## Project Timeline

- Entries 1-8: plan, M0, M1 (PR #1), M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, namespace and rename, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10, merged as `316902f`).
- Entry 15 (this): 0.1.0 published by hand, `v0.1.0` tagged.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| `main` at `316902f` (PR #10) | CI green |
| npm `@ctx-engineering/cue` | 0.1.0 is `latest`; a `0.0.0-stage` stub version also exists |
| tag `v0.1.0` | on `316902f`, pushed |
| automated releases | on: trusted publisher configured, `RELEASE_ENABLED=true` |

## Work Done This Session

- `npm ci`, `npm run check` (134/134) and `npm run smoke` passed on `316902f`; CI on `main` passed.
- `npm publish` failed with `EOTP`. The account (`node-one`, 2FA `auth-and-writes`) uses a passkey,
  so there is no OTP code. npm 10.9.8 never offers the browser flow. npm 11 prints an
  `npmjs.com/auth/cli/...` link, but only waits for it in an interactive terminal, and the harness
  redacts the link. The user ran `npx -y npm@11 publish <tarball> --access public` in their own
  terminal.
- The tarball was packed first (shasum `54b88f9...`, 7 files) so publishing needs no rebuild.
- While npm processed the upload, the registry showed only `0.0.0-stage`, a stub
  (`"stub": true`, "awaiting a staged release"). `npm stage list` showed nothing. About a minute
  later 0.1.0 appeared as `latest`, with the expected shasum. The tarball URL returned 404 for
  roughly 5 more minutes before it became downloadable.
- A fresh `npm i -g @ctx-engineering/cue@0.1.0` printed `0.1.0` for both `cue --version` and
  `cued --version`. `v0.1.0` was then tagged on `316902f` and pushed.

### Automated releases enabled

- The user ran `npm trust github @ctx-engineering/cue --repo ctx-engineering/cue --file release.yml --env npm --allow-publish`
  (npm 11, with passkey). `npm trust list` needs 2FA, so it was not read back from here.
- Release workflow dispatch (dry run, run 48063528975): success. Its log shows "OIDC token exchange
  with the npm registry succeeded", "Found git tag v0.1.0", and "no new version is released".
- `gh variable set RELEASE_ENABLED --body true`. From now on, a `fix`/`feat` (or other allowed type)
  merge to `main` publishes with provenance.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm run check` | pass | 134/134 |
| `npm run smoke` | pass | packed tarball installed, job succeeded |
| `npm view @ctx-engineering/cue` | 0.1.0 `latest` | shasum `54b88f9ea4f5...` matches the packed tarball |
| global install from npm | pass | `cue`/`cued --version` -> 0.1.0 |
| `git ls-remote --tags origin v0.1.0` | `316902f` | |
| release workflow dry run | success | OIDC exchange OK; 0 commits since v0.1.0 |

## Open Questions / Blockers

- The `0.0.0-stage` stub stays in the version list. It is harmless while `latest` is 0.1.0.
  Unpublishing it is optional.

## Next Steps

1. Watch the first automated release (the next releasable merge to `main`), and check its provenance.
2. vitest 4 upgrade PR for the dev-dependency alerts. It can also carry the uncommitted journal sync.
3. M5 plan, on the other machine.
