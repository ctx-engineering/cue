---
id: ent_01a2522b-08d4-76cb-bae8-1b4680c29b96
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 9
title: "CI workflow enabled, djournal upgraded to 0.15.1, new-machine setup documented"
summary: "After PR #3 (M4) merged, moved docs/ci.yml to .github/workflows/ci.yml, upgraded djournal assets to 0.15.1 with the pi harness, and documented new-machine setup in the README, on branch ci-workflow. A clean npm ci plus npm run check passes 129/129 on Node 22 and Node 24; the push and the first CI run are still pending."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-07T20:21:21.886Z"
updatedAt: "2026-12-07T20:44:51.504Z"
source: manual
metadata:
  codeReferences:
    - path: .github/workflows/ci.yml
      relation: changes
    - path: README.md
      relation: changes
    - path: .gitignore
      relation: changes
    - path: .agents/
      kind: directory
      relation: changes
    - path: .pi/extensions/djournal.ts
      relation: changes
links:
  - id: lnk_01a2522b-0907-7d91-8263-25a39aa6bc22
    fromEntryId: ent_01a2522b-08d4-76cb-bae8-1b4680c29b96
    toEntryId: ent_01a2034b-a61d-7d70-909b-8a3170d45994
    relation: references
    createdAt: "2026-12-07T20:21:21.886Z"
    targetPath: 2026-11-22-04-m4-identity-safety-complete.md
  - id: lnk_01a2522b-093f-7f30-b9e5-fea2f49d8aa0
    fromEntryId: ent_01a2522b-08d4-76cb-bae8-1b4680c29b96
    toEntryId: ent_01a1f79f-d443-7a05-a2ae-337e9b5cb2c8
    relation: references
    createdAt: "2026-12-07T20:21:21.886Z"
    targetPath: 2026-11-20-02-m0-scaffold.md
  - id: lnk_01a25237-77b4-720f-a515-d116d5bd85db
    fromEntryId: ent_01a2522b-08d4-76cb-bae8-1b4680c29b96
    toEntryId: ent_01a25237-778e-76a1-a24f-57a512712294
    relation: references
    createdAt: "2026-12-07T20:34:56.000Z"
    targetPath: ../decisions/2026-12-07-01-decision-ctx-engineering-namespace.md
---

# Entry 9: CI enabled, new-machine setup

## Project Timeline

- Entries 1-4: milestone plan, M0 scaffold (CI parked at `docs/ci.yml`), M1 single node (PR #1).
- Entry 5: M3 plan; M2 dropped (decision).
- Entry 6: M3 done except Cursor; merged as PR #2.
- Entries 7-8: plan and completion of `cue stats`, wait reasons and M4; merged as PR #3 on 2026-11-23.
- Entry 9 (this): CI workflow enabled, djournal 0.15.1, new-machine setup, preparing for M5 on another machine.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| M0-M4 | on `main` (PR #3 merged) |
| CI (`.github/workflows/ci.yml`, Node 22 + 24) | committed on `ci-workflow`; not yet pushed or run on GitHub |
| djournal assets | 0.15.1; harnesses claude-code, codex, grok-bot, pi |
| Shared journal under `.journal/work/` | identical to the global store (`diff -rq`), so a clone carries the full history |
| Cursor adapter | deferred |
| M5 (multiple hosts) | not started; the user plans to do it on another machine |

## Work Done This Session

### djournal upgrade

`npm i -g djournal@latest` (0.14.5 to 0.15.1), then `djournal upgrade --target . --yes`. This
updated the journal hook, AUTOMATION rules and workflow skill, and added the `journal-setup` skill
and the pi extension (`.pi/extensions/djournal.ts`). The `journal install` command in
`.gitignore` and the README now includes `pi`.

### CI

CI was parked because the `gh` token lacks the `workflow` scope (it still does: `repo`, `gist`,
`read:org`). `origin` is SSH and SSH auth to GitHub works, so pushing the workflow over SSH is
expected to work; the push is the real test. If GitHub refuses it, run
`gh auth refresh -h github.com -s workflow`. `git mv docs/ci.yml .github/workflows/ci.yml`; the
workflow itself is unchanged (npm ci, lint, build, test on Node 22 and 24).

### New-machine setup

The README "Development" section now lists clone, `npm ci` and `npm run check`; notes that the tests
use recorded fixtures, so the `claude` and `codex` CLIs are needed only for manual runs; and
corrects the journal paragraph: `.journal/work/` is committed and only `.journal/.install/` is
ignored, then run `npm i -g djournal` and `journal install ... --yes`.

### Namespace, rename and repo move

Release namespace decided as `ctx-engineering` (decision entry); the user created the npm and
GitHub orgs and moved the repo to `ctx-engineering/cue` (`origin` updated). `@cue/cli` is now
`@ctx-engineering/cue` (package.json, vitest alias, CLI test import, lockfile, README); the other
packages stay private `@cue/*`. `npm run check` passed 129/129 after the rename (Node 22).

## Key Implementation Details

- libeam comes from npm (`0.3.0` in daemon and cli), so a fresh clone needs no local link.
- The store uses built-in `node:sqlite`, so there are no native build dependencies; Node >= 22.13.
- The e2e tests set 60-120s per-test timeouts, so slower CI runners have room (`cli.auth.e2e` took
  about 19s locally).
- `djournal sync --dry-run` needs `--work <slug>` here because the global store has no
  `state.json`; this session is bound through djournal's session state.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm ci && npm run check` (Node 22.22.3, on `main`) | pass | 16 files, 129/129 tests |
| `npm ci && npm run check` (Node 24.16.0, on `main`) | pass | 16 files, 129/129 tests |
| `npx eslint .` after README edit | pass | |
| `diff -rq` store vs repo `.journal/work/<slug>` | identical | before this entry |
| `npm run check` after CLI rename (Node 22) | pass | 129/129 |
| GitHub Actions run | not run | pending push |

## Files Modified

| File | Changes |
| --- | --- |
| `docs/ci.yml` to `.github/workflows/ci.yml` | moved, content unchanged |
| `README.md` | new-machine setup, CI status, corrected journal paragraph |
| `.gitignore` | `pi` added to the install command in the comment |
| `.agents/`, `.claude/skills/`, `.pi/`, `integrations/grok-bot/` | djournal 0.15.1 assets |

## Decisions

- Release namespace `@ctx-engineering` / GitHub org `ctx-engineering` (decision entry).

## Open Questions / Blockers

- Whether the SSH push of a workflow file succeeds without the `workflow` token scope.

## Next Steps

1. Push `ci-workflow`, open a PR, watch the first Actions run on Node 22 and 24, merge.
2. Sync the journal (`djournal sync --work <slug>`) after any further entry edits.
3. On the other machine: clone, `npm ci`, `npm run check`, `npm i -g djournal`, `journal install`.
4. Write the M5 plan (runner nodes with libeam roles; store-backed leases across nodes) with
   journal-plan, then implement.
5. Cursor adapter when `cursor-agent` is available.

## Commits This Session

- `d963d69` chore(journal): upgrade djournal assets to 0.15.1 and add the pi harness
- `a86bf74` ci: enable the GitHub Actions workflow and document new-machine setup
- `6a6635f` chore(journal): record CI enablement and new-machine setup
- `f6a1d99` chore(journal): record the ctx-engineering release namespace decision
- `1d23875` chore(cli): rename @cue/cli to @ctx-engineering/cue; point the README at ctx-engineering/cue
