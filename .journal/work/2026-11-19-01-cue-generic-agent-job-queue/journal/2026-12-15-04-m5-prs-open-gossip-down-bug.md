---
id: ent_01a27a9c-bfff-7bed-9b15-d8553ef0bb03
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: status
entryNumber: 23
title: "M5 PRs #12 and #13 open; third libeam bug: gossip-detected node failures never deliver down"
summary: "PR #12 (phase 0) and PR #13 (phase 1, stacked) are open. #13's CI failed the crash test on Node 22. The cause is a libeam bug: a node failure detected by gossip never reaches handleNodeFailure and stops the heartbeat, so watchers get no down. The spike only passed because it killed the peer before the remote watch was set up."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-15T16:50:22.848Z"
updatedAt: "2026-12-15T16:50:22.848Z"
source: manual
metadata:
  codeReferences:
    - path: packages/daemon/test/libeam-cluster.test.ts
      relation: mentions
links:
  - id: lnk_01a27a9c-c000-7f19-8567-8753611db529
    fromEntryId: ent_01a27a9c-bfff-7bed-9b15-d8553ef0bb03
    toEntryId: ent_01a27a96-02d1-70a2-a2c0-8a31e09e9313
    relation: references
    createdAt: "2026-12-15T16:50:22.848Z"
    targetPath: 2026-12-15-03-m5-phase1-done-libeam-0-5-0.md
---

# Entry 23: M5 PRs open; gossip-detected failures lose down

## Project Timeline

- Entries 1-17: plan, M0-M4, CI and releases, cued on the Mac, permission options; 0.2.0 released.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entries 19-20: phase 0 spike; libeam 0.4.0 routes remote calls through the mailbox.
- Entries 21-22: Phase 1 done (store-side caps, history v5, async LeaseStore) on libeam 0.5.0.
- Entry 23 (this): PRs #12 and #13 opened; third libeam bug found (gossip failures drop down).

## Current State

- PR #12 `m5-phase0-libeam-spike` → `main`: CI passed.
- PR #13 `m5-phase1-history` → `m5-phase0-libeam-spike`: CI failed on Node 22 in "delivers down for a watched remote actor when its node crashes". On Node 24 every test passed, and the job was then cancelled because Node 22 failed.
- No code changed since entry 22.

## Investigation

libeam 0.5.0 has two failure detectors:

1. The heartbeat emits `node_failed`, which the `ActorSystem` wires to `handleNodeFailure`.
2. Gossip's failure timeout emits `member_leave`, which nothing wires to `handleNodeFailure`. `HeartbeatManager.handleMemberLeave` also stops tracking the peer.

When gossip wins the race, the failure is lost.

Evidence (local, `-t crashes`):

- As written, the test passes 8/8. The `down` comes from "Failed to setup remote watch, treating as dead": the peer is killed while `watch:add` is still in flight.
- With a 1 s wait after `watchPeer`, so the watch is established before the kill: 3/3 runs time out waiting for `down`. That matches CI.
- Same wait plus gossip `failureTimeoutMs: 20000`: the heartbeat wins and `down` arrives.

So the phase 0 conclusion in entry 19 that "down arrives after about 5 s, from the heartbeat" was wrong: the test never reached the heartbeat path. M5's hub depends on `down` to reclaim a crashed runner's leases. Lease expiry still reclaims them, so a lost `down` only makes reclaim slower.

The brief is `/root/wrk/libeam/.brief-gossip-down.md` (git-excluded). It asks for both detectors to call `handleNodeFailure` once per node incarnation, for down on graceful leave to be decided and documented, for tests, and for a 0.5.1 release.

## Next Steps

1. Send the brief to the rex `libeam` session (needs the user's go-ahead).
2. Fix the cue spike so the watch is established before the kill, then bump libeam once it is fixed.
3. Re-run CI on #12 and #13.
