---
id: ent_01a2552f-bd2a-7bc4-830b-b00e41c3d3b9
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 13
title: "GitHub repository hardened: squash-only, main and tag rulesets, npm environment, GitHub-owned actions, security scanning"
summary: "At the user's request, applied hardening settings to ctx-engineering/cue: squash-only merges with PR titles, a main ruleset (PRs only, required title and check (22)/(24) from GitHub Actions, linear history), a v* tag ruleset, an npm environment limited to main, GitHub-owned actions only, and Dependabot, secret scanning and private reporting. The workflows and README were updated to match (release.yml runs in the npm environment; Dependabot titles pass the release policy)."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-08T10:25:21.790Z"
updatedAt: "2026-12-08T10:59:24.764Z"
source: manual
metadata:
  codeReferences:
    - path: .github/workflows/release.yml
      relation: changes
    - path: .github/workflows/ci.yml
      relation: changes
    - path: .github/dependabot.yml
      relation: changes
    - path: README.md
      relation: changes
links:
  - id: lnk_01a2552f-bd48-7a9a-beb2-19801ca9825c
    fromEntryId: ent_01a2552f-bd2a-7bc4-830b-b00e41c3d3b9
    toEntryId: ent_01a2551d-4ffa-79a4-9d1b-1fe8211964a6
    relation: references
    createdAt: "2026-12-08T10:25:21.790Z"
    targetPath: 2026-12-08-01-semantic-release.md
---

# Entry 13: GitHub repository hardening

## Project Timeline

- Entries 1-4: milestone plan, M0 scaffold, M1 single node (PR #1).
- Entries 5-6: M3 plan and completion (PR #2); M2 dropped.
- Entries 7-8: `cue stats`, wait reasons, M4 (PR #3).
- Entry 9: CI enabled, djournal 0.15.1, ctx-engineering namespace, CLI renamed, repo moved.
- Entries 10-11: npm release plan and setup.
- Entry 12: releases switched to semantic-release.
- Entry 13 (this): GitHub repository settings hardened.

## Current State

### Components Status

| Setting (ctx-engineering/cue) | State (read back via API) |
| --- | --- |
| Merging | squash only; title `PR_TITLE`, message `PR_BODY`; delete branch on merge; update-branch button |
| Ruleset `main` (id 29009788) | deletion, non_fast_forward, required_linear_history, pull_request (0 approvals, squash only, resolved threads), required_status_checks (strict; `title`, `check (22)`, `check (24)`, integration 15368 = GitHub Actions); admins bypass only through a PR |
| Ruleset `release tags` (id 29009790) | `refs/tags/v*`: deletion, update, non_fast_forward blocked; creation allowed |
| Environment `npm` | custom deployment branch policy: `main` only |
| Actions | `selected`: GitHub-owned only; default token read-only; cannot approve PRs (already so) |
| Security | Dependabot alerts and security updates, secret scanning and push protection, private vulnerability reporting: enabled |

Branch `ci-workflow` was pushed over SSH; workflow files were accepted without the token's
`workflow` scope. It is PR #9 ("ci: enable CI and npm releases with semantic-release"). The first
CI run (Actions run 48045018027) passed `title`, `check (22)` and `check (24)`, with the tarball
smoke test passing on both Node versions; the PR is mergeable (CLEAN).

On push, GitHub reported 9 Dependabot alerts on `main`: 3 critical, 2 high, 3 moderate, 1 low.
All are development dependencies (tinypool, cross-spawn, minimatch, vitest, @vitest/mocker); the
fixes need vitest 4. Nothing affected ships in the npm package.

## Work Done This Session

- Applied the settings above with `gh api` (repo PATCH, vulnerability-alerts,
  automated-security-fixes, private-vulnerability-reporting, actions permissions, environments,
  rulesets) and read them back.
- `release.yml`: `environment: npm`. npm trusted publishing checks only repo and workflow file,
  so without the environment a `release.yml` edited on another branch and run by hand could
  publish. The trusted publisher must now include `--env npm`; the README was updated.
- `ci.yml`: explicit `permissions: contents: read`.
- `.github/dependabot.yml`: npm and github-actions, `open-pull-requests-limit: 0` (security
  updates only, per GitHub's docs on customizing security PRs), prefixes `build` / `chore` (dev) /
  `ci` with scope. `build(deps): ...`, `chore(deps-dev): ...` and `ci(deps): ...` pass
  `check-pr-title`.
- README: "Repository settings" list.

## Decisions

- Admins bypass the `main` ruleset only through a PR, never by direct push, so that every commit
  on `main` passes the release policy. As a result, journal commits must go through PRs too.
- Not changed: org-level 2FA requirement, npm 2FA and token settings (the user's decisions), and
  pinning actions to SHAs (low value with GitHub-owned actions only).

## Validation

| Check | Result |
| --- | --- |
| `gh api .../rules/branches/main` | deletion, non_fast_forward, required_linear_history, pull_request, required_status_checks |
| Ruleset 29009788 required checks | three contexts, integration_id 15368 |
| Ruleset 29009790 | tag `refs/tags/v*`, deletion/update/non_fast_forward |
| Environment `npm` branch policies | `["main"]` |
| Dependabot title samples through `check-pr-title.mjs` | valid |
| GitHub Actions on PR #9 | pass: title, check (22), check (24); smoke passed on both |

## Open Questions / Blockers

- Whether Dependabot security PRs honour `commit-message` exactly as configured; to be seen
  on the first one.

## Next Steps

1. Squash-merge PR #9 (user).
2. From `main`: publish 0.1.0 by hand, tag `v0.1.0`.
3. Next release: trusted publisher with `--env npm`, manual dry run, `RELEASE_ENABLED=true`.
4. Separate PR: vitest 4 upgrade to clear the dev-dependency alerts.
5. M5 plan on the other machine.

## Commits This Session

- `79c81d1` ci: read-only CI token and an npm environment for releases; document repository settings
- `dc56a17` ci(deps): conventional titles for Dependabot security PRs
