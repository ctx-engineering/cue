---
id: ent_01a25b89-46eb-7c38-aa86-47ac28b14952
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 17
title: "Claude pool options shipped in 0.2.0, the first automated release; Mac pool on acceptEdits"
summary: "Headless Claude jobs were denied every tool that asks for permission. PR #11 added validated claude pool options (permissionMode, allowedTools, disallowedTools), and its merge published 0.2.0 through semantic-release with provenance, the first automated release. The Mac and N1 run 0.2.0, and the Mac pool uses options.permissionMode: acceptEdits."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-09T16:00:52.972Z"
updatedAt: "2026-12-10T09:20:00.000Z"
source: manual
metadata:
  codeReferences:
    - path: packages/harness/src/adapters/claude.ts
      relation: changes
    - path: packages/harness/test/claude.test.ts
      relation: changes
    - path: cue.example.yaml
      relation: changes
    - path: README.md
      relation: changes
links:
  - id: lnk_01a25b89-46ec-7861-a9a7-aa62077fdbf9
    fromEntryId: ent_01a25b89-46eb-7c38-aa86-47ac28b14952
    toEntryId: ent_01a25b7a-b431-7b0b-8be4-c62b3a3169aa
    relation: references
    createdAt: "2026-12-09T16:00:52.972Z"
    targetPath: 2026-12-09-01-cued-on-macos-over-ssh.md
---

# Entry 17: Claude permission options

## Project Timeline

- Entries 1-8: plan, M0, M1 (PR #1), M3 (PR #2), M4 (PR #3).
- Entries 9-15: CI, release setup, hardening (PR #9), race fix (PR #10), 0.1.0 published, auto releases on.
- Entry 16: cued on the Mac; N1 is a libeam client over Tailscale.
- Entry 17 (this): Claude permission options; the Mac pool uses acceptEdits.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| Mac pool `claude:default` | 0.2.0, `options.permissionMode: acceptEdits` (the `bin` stopgap is removed) |
| npm | 0.2.0 `latest`, published by the release workflow with provenance; GitHub release `v0.2.0` |
| N1 client | 0.2.0 |

## Work Done This Session

- The user asked to support both a permission mode and tool allowlists, and to use a permission
  mode for now.
- Stopgap on the Mac: extra `bin` arguments go to `claude` before `-p`. With `acceptEdits`, job
  job-20261209-90f265 wrote `hello.txt` in `~/.cue/work/permtest` ($0.13, 2 turns). Before that,
  job-20261209-cdba46 failed to start only because its workdir did not exist yet.
- Adapter: `ClaudeOptionsSchema` (strict): `permissionMode` (string, passed through, because
  Claude Code 2.1.267 lists `acceptEdits, auto, bypassPermissions, manual, dontAsk, plan` and the
  set changes), `allowedTools` and `disallowedTools` (string arrays). `validateOptions` runs at
  boot. The tool flags are variadic in Claude Code, so they go last and each rule is its own
  argument; rules can contain spaces or commas.
- Docs: README adapter table and `cue.example.yaml`.

### Shipped (2026-12-10)

- PR #11 `feat(harness): claude pool options for permission mode and tool rules`: CI green
  (`title`, `check (22)`, `check (24)`), squash-merged. Release run 48511236361: "Selected a minor
  release from 1 commit(s) after 0.1.0", then "Published @ctx-engineering/cue@0.2.0" with a signed
  provenance statement and GitHub release v0.2.0.
- The 0.2.0 tarball took about 2 minutes to become downloadable. The Mac and N1 were upgraded with
  `npm i -g`. The Mac's config moved to `options.permissionMode`, and job job-20261210-b526ac
  (from N1) appended to `hello.txt`.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm run check` | pass | 17 files, 136/136 (2 new claude tests) |
| example config through `validateOptions` | pass | claude and codex pools |
| real job with acceptEdits on the Mac | succeeded | file written (0.1.0 `bin` stopgap, then 0.2.0 options) |
| PR #11 CI and release workflow | pass | 0.2.0 published with provenance |

## Next Steps

1. M5 plan (entry 18).
