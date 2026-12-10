---
id: ent_01a25b7a-b431-7b0b-8be4-c62b3a3169aa
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: status
entryNumber: 16
title: "cued 0.1.0 on the user's Mac under launchd; N1 submits directly over libeam on the tailnet"
summary: "Set up cued from npm on the Mac (nodeone, macOS 26.5 arm64) as a launchd agent bound to its Tailscale IP, with signed clients n1 and local. N1 joins the cluster directly as a libeam client, and a real Claude job succeeded with no firewall change. An SSH-wrapper detour was tried first and removed at the user's request."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-09T15:44:57.906Z"
updatedAt: "2026-12-09T15:56:00.000Z"
source: manual
links:
  - id: lnk_01a25b7a-b432-7912-805c-732341706161
    fromEntryId: ent_01a25b7a-b431-7b0b-8be4-c62b3a3169aa
    toEntryId: ent_01a255af-6d02-7fd5-bbb4-61ec70655e2b
    relation: references
    createdAt: "2026-12-09T15:44:57.906Z"
    targetPath: 2026-12-08-04-first-npm-release-0-1-0.md
---

# Entry 16: cued on the Mac, N1 as a libeam client over Tailscale

## Project Timeline

- Entries 1-8: plan, M0, M1 (PR #1), M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, namespace and rename, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10).
- Entry 15: 0.1.0 published by hand, `v0.1.0` tagged, automated releases enabled.
- Entry 16 (this): first real cross-host use. cued runs on the Mac, and N1 joins it over libeam.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| Mac `nodeone` (Tailscale 100.113.32.127, user `cali`) | cued 0.1.0 under launchd `engineering.ctx.cued`; survives `kickstart -k` |
| N1 -> Mac | direct libeam client, signed as `n1` (scope all); settings in `~/.config/cue/env` (0600) |
| Mac local CLI | `~/.cue/bin/cue`, signed as `local` |

## Work Done This Session

### Access

- Tailscale SSH is unavailable on the Mac: "does not run in sandboxed Tailscale GUI builds".
  The user turned on macOS Remote Login and added N1's `~/.ssh/local.pub`.
- The Mac already had node 22.22.1 (nvm), cue/cued 0.1.0 from npm, and Claude Code 2.1.267.

### SSH wrapper detour, then the direct connection

First pass: cued on loopback, and N1 submitted through a `cue-mac` SSH wrapper. The reason was a
worry that the CLI's random base port (`20000 + 3k`, with no environment variable to set it)
would need N1's ufw opened for cued to reach back. The user rejected this. Remote scheduling over
libeam is cue's core feature, and the 2026-11-20 decision (the CLI is a libeam client node) names
tailnets explicitly. The wrapper was deleted.

Second pass: cued binds and advertises `100.113.32.127` (Tailscale only). `clients` has `n1` and
`local` (Ed25519, all verbs, scope all). The cookie was copied to N1's `~/.config/cue/cookie` (0600)
over SSH and never printed. The N1 client uses `CUE_CLIENT_ADDRESS=100.109.169.87`.
It worked with no ufw change on N1. A one-off CLI call (`list`) took 2.5 s, mostly the cluster join.
This was not investigated further: either libeam only needs connections the client opens, or ufw's
connection tracking lets the replies through. A long-lived client that subscribes to events might
still need an inbound rule; check that in M5.

### Mac layout (`~/.cue`)

- `cue.yaml`: `dataDir` `/Users/cali/.cue/data`, `node.id` `cued-nodeone`, bind and advertise
  `100.113.32.127:47100`, one `claude` pool with an absolute `bin`, default `process-group`
  isolation, `clients` n1 and local.
- `cookie` (0600, generated on the Mac; never printed). `bin/cue` and `bin/cued-launch` are
  wrappers that set PATH (nvm node, `~/.local/bin`) and read the cookie. launchd does not read the
  shell profile.
- `~/Library/LaunchAgents/engineering.ctx.cued.plist` (0600): RunAtLoad, KeepAlive, logs in
  `~/.cue/logs/`. Bootstrapped into `gui/<uid>`.

### Findings

- Over SSH, `claude -p` reports "Not logged in". The credential is in the login Keychain, which an
  SSH session cannot open. A launchd agent in the GUI domain can open it, and the job succeeded.
  Running `claude` interactively over SSH therefore says nothing about whether cue jobs will work.
- The process code is POSIX (`detached`, `kill(-pgid)`), so it works on Darwin. Only
  `systemd-scope` is Linux-only, and it is not used.
- Jobs load the user's own `~/.claude` setup (a SessionStart hook ran). The adapter passes no
  permission flags, so tool-using jobs will hit permission denials until a pool sets them.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `launchctl print gui/<uid>/engineering.ctx.cued` | running | stderr: `cued: node cued-nodeone up` |
| SSH-wrapper submit (first pass) | `succeeded` in 3 s | job-20261209-b3f09e, $0.0657 |
| N1 `cue submit` over libeam (signed `n1`) | `succeeded` in 3.5 s | job-20261209-0fe931; `cue audit` shows `n1 submit ok` |
| `launchctl kickstart -k`, then `cue list` | pass | new pid, job history intact |

## Open Questions / Blockers

- Blocked by the auto-mode classifier: installing `@ctx-engineering/cue` globally on N1 and adding
  `. ~/.config/cue/env` to `~/.bashrc`. Left for the user. The test used the repo's
  `packages/cli/dist/cue.js`.

## Next Steps

1. Pool permission settings for real coding jobs (for example a permission mode or allowed
   tools), and workdirs on the Mac.
2. M5: a fixed client port option, long-lived clients and events across hosts, several daemons.
3. vitest 4 upgrade PR, which also carries the uncommitted journal sync.
