---
id: ent_01a27e96-dad5-7d36-9ca7-c312da027302
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 24
title: "libeam 0.5.1: gossip-detected node failures deliver down; crash spike fixed, PRs #12 and #13 green"
summary: "libeam 0.5.1 routes gossip and heartbeat failure detection into handleNodeFailure once per outage. cue's Phase 0 branch is bumped to it, and its crash test now waits for the watch to be established, expects a single down with reason killed, and uses ports below the ephemeral range. Phase 0 is merged into Phase 1, and CI passes on both PRs."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-16T11:22:25.366Z"
updatedAt: "2026-12-16T11:22:25.366Z"
source: manual
metadata:
  codeReferences:
    - path: packages/daemon/test/libeam-cluster.test.ts
      relation: changes
    - path: packages/daemon/package.json
      relation: changes
    - path: packages/cli/package.json
      relation: changes
links:
  - id: lnk_01a27e96-dad6-7e7f-b69c-fdf34e98f07d
    fromEntryId: ent_01a27e96-dad5-7d36-9ca7-c312da027302
    toEntryId: ent_01a27a9c-bfff-7bed-9b15-d8553ef0bb03
    relation: references
    createdAt: "2026-12-16T11:22:25.366Z"
    targetPath: 2026-12-15-04-m5-prs-open-gossip-down-bug.md
---

# Entry 24: libeam 0.5.1, crash spike fixed, PRs green

## Project Timeline

- Entries 1-17: plan, M0-M4, CI and releases, cued on the Mac, permission options; 0.2.0 released.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entries 19-20: phase 0 spike; libeam 0.4.0 routes remote calls through the mailbox.
- Entries 21-22: Phase 1 done (store-side caps, history v5, async LeaseStore) on libeam 0.5.0.
- Entry 23: PRs #12 and #13 opened; gossip-detected failures lost `down` in libeam.
- Entry 24 (this): libeam 0.5.1 fixes that; spike corrected; both PRs green.

## Current State

- PR #12 (`m5-phase0-libeam-spike` → `main`): libeam 0.5.1 and the corrected spike. Retitled "fix(deps): libeam 0.5.1, remote calls through the mailbox and node failures deliver down". CI passed.
- PR #13 (`m5-phase1-history` → `m5-phase0-libeam-spike`): Phase 0 merged in (no force-push). CI passed.
- Both wait for the user's review and merge. After #12 merges, retarget #13 to `main`.

## Work Done This Session

- The brief was sent to the rex `libeam` session. It released 0.5.1 (libeam PR #5). Every node-failure detection reaches `handleNodeFailure` once per outage. Gossip removal no longer stops heartbeat tracking. A graceful leave closes watches with reason `normal` after `failureTimeoutMs`.
- On `m5-phase0-libeam-spike` (`e773f8e`):
  - libeam pinned to 0.5.1 in daemon and cli.
  - The crash test waits 1 s after `watchPeer`, so `watch:add` is answered before the kill. It expects exactly `peer:{"type":"killed"}` within 7 s, and still one `down` 6 s later, after both detectors have fired.
  - Test ports moved to 20000-31999 in steps of 6. Each node binds `port`, `port+1` and `port+2`. The old range, 30000-45000, overlapped Linux's ephemeral range (32768+), which caused a one-off "Address already in use".
- `b9b9f66` merges Phase 0 into Phase 1. The `package.json` and lockfile conflicts were resolved to 0.5.1.

## Validation

| Command | Result | Notes |
|---|---|---|
| crash test alone, 3 runs | 2 passed, 1 "Address already in use" | led to the port-range change |
| whole spike file, 5 runs | 25/25 passed | before the port change |
| `npm run check` on phase 0 | passed | 141 tests |
| `npm run check` on phase 1 after merge | passed | 153 tests |
| CI #12 and #13 | passed | Node 22 and 24, title |

## Next Steps

1. User reviews and merges #12, then retargets #13 to `main` and merges it.
2. Phase 2: history replication and the hub lease authority. Handle `events.job_id REFERENCES jobs(id)` ordering on replicas.

## Commits This Session

- `e773f8e` fix(deps): libeam 0.5.1, node failures detected by gossip deliver down
- `b9b9f66` Merge branch 'm5-phase0-libeam-spike' into m5-phase1-history
