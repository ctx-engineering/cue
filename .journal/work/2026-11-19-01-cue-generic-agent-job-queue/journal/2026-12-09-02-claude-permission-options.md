---
id: ent_01a25b89-46eb-7c38-aa86-47ac28b14952
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 17
title: "Claude pool options: permissionMode, allowedTools, disallowedTools; Mac pool on acceptEdits"
summary: "Headless Claude jobs were denied every tool that asks for permission. The Mac pool now runs with --permission-mode acceptEdits, passed through `bin` because 0.1.0 has no options for it, and a file-writing job succeeded. Branch feat-claude-permission-options adds validated claude pool options for a permission mode and allow/deny tool lists."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-09T16:00:52.972Z"
updatedAt: "2026-12-09T16:00:52.972Z"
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
| Mac pool `claude:default` | `bin: [claude, --permission-mode, acceptEdits]` as a stopgap on 0.1.0 |
| `feat-claude-permission-options` | committed, not pushed; a `feat` title releases 0.2.0 |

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

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm run check` | pass | 17 files, 136/136 (2 new claude tests) |
| example config through `validateOptions` | pass | claude and codex pools |
| real job with acceptEdits on the Mac | succeeded | file written |

## Next Steps

1. Push the branch and open a PR (`feat(harness): …`). The merge publishes 0.2.0 through the
   release workflow, the first automated release.
2. Upgrade the Mac to 0.2.0 and move `--permission-mode` from `bin` to `options.permissionMode`.
3. M5.
