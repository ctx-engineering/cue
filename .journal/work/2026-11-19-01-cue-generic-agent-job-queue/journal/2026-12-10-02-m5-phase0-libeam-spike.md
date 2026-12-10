---
id: ent_01a26017-f2a2-76b2-8771-65ae60f48345
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 19
title: "M5 phase 0: libeam across two nodes; remote calls bypass the mailbox"
summary: "A two-node libeam test (hub in-process, peer as a child process) pins the cross-node behaviour M5 relies on. Roles, gossip metadata and remote down after a crash work, with detection around 5 s. Local calls serialize, but libeam 0.3.0 runs inbound remote calls and casts outside the mailbox, so the M1 one-handler-at-a-time rule does not hold for remote senders. That hits the plan's rethink checkpoint before Phase 1."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-10T13:15:11.907Z"
updatedAt: "2026-12-10T13:15:11.907Z"
source: manual
metadata:
  codeReferences:
    - path: packages/daemon/test/libeam-cluster.test.ts
      relation: changes
    - path: packages/daemon/test/fixtures/libeam-peer.mjs
      relation: changes
    - path: packages/daemon/src/actors/gateway.ts
      relation: mentions
links:
  - id: lnk_01a26017-f2a3-729a-8aa3-e64acb6b7f3b
    fromEntryId: ent_01a26017-f2a2-76b2-8771-65ae60f48345
    toEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    relation: references
    createdAt: "2026-12-10T13:15:11.907Z"
    targetPath: 2026-12-10-01-plan-m5-multi-host.md
  - id: lnk_01a26017-f2a3-7206-89ed-e21387e48971
    fromEntryId: ent_01a26017-f2a2-76b2-8771-65ae60f48345
    toEntryId: ent_01a1f9ab-c414-7f15-ad3d-94f0ece03c52
    relation: references
    createdAt: "2026-12-10T13:15:11.907Z"
    targetPath: ../decisions/2026-11-20-05-decision-m1-runtime-shape.md
---

# Entry 19: M5 phase 0, libeam across two nodes

## Project Timeline

- Entries 1-8: plan (entry 1), M0, M1 (PR #1), M2 dropped, M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, `ctx-engineering` namespace, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10).
- Entry 15: 0.1.0 published by hand, `v0.1.0`, automated releases enabled.
- Entry 16: cued on the Mac (`nodeone`); N1 is a libeam client over Tailscale.
- Entry 17: Claude permission options (PR #11); 0.2.0 is the first automated release.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entry 19 (this): M5 phase 0 spike. Remote calls bypass the libeam mailbox; the fix path awaits a decision.

## Current State

### Components Status

- Branch `m5-phase0-libeam-spike` (not pushed): the journal commit, then the spike test.
- Phase 0 is done. Phase 1 has not started: the plan's checkpoint ("if remote handlers interleave,
  rethink before Phase 1") was triggered.

## Work Done This Session

### Two-node spike

`packages/daemon/test/libeam-cluster.test.ts` starts node `hub` in the test process, with role
`hub` and actor `spike.probe`. It starts node `peer` as a child process
(`test/fixtures/libeam-peer.mjs`), with role `runner`, metadata `pools`, and actor `spike.peer`,
so the test can SIGKILL it. Results on libeam 0.3.0:

| Question | Result |
|---|---|
| Does a handler awaiting a remote call keep its mailbox blocked for **local** senders? | Yes: a local `ping` waits until `relay` ends. |
| Is a **remote** call queued behind a suspended handler? | **No.** A cycle (hub calls peer, peer calls hub's `ping`) completes instead of deadlocking: `cycle:start, ping, cycle:end`. |
| Do concurrent remote calls into one actor serialize? | **No.** Two calls from the peer overlap: `hold:start, hold:start, hold:end, hold:end`. |
| Do roles and gossip metadata reach other nodes? | Yes: `getMembersByRole("runner")` and `getMetadata("peer", "pools")` on `DistributedCluster`. |
| Does `ctx.watch` on a remote actor deliver `down` when its node crashes? | Yes, about 5.02 s after SIGKILL (3 runs: 5018, 5018 and 5025 ms). The reason is a `TimeoutError` ("request to peer", 5000 ms), and the node leaves `getMembers()`. |

### Root cause

In `node_modules/libeam/dist/actor_system.js`, `_handleRpcCall` ends with
`return actor.handleCall(message)`, and the `cast` branch of `_handleRpcCast` calls
`actor.handleCast(message)` directly. Neither goes through the mailbox or checks
`processingActors`, unlike the local `dispatchCall` path (`_syncLocalCall` and `processMailbox`).
So the M1 decision's rule that "handlers run one at a time and are awaited" holds only for messages
from the same node.

### Failure detection

The ~5 s comes from libeam's `HeartbeatManager`, not gossip `failureTimeoutMs` (1500 ms in the
test). The defaults are `intervalMs` 1000, `maxMissedHeartbeats` 3, and a transport request
timeout of 5000 ms. `createSystem` in 0.3.0 doesn't expose heartbeat settings. Phase 3's lease TTL
and requeue timing should assume a detection delay of about 5 s.

### Exposure of the shipped 0.2.0 Gateway

Every CLI call already reaches `cue.gateway` as a remote call, so Gateway handlers can interleave.
Reviewing `gateway.ts` found no check-then-act race. `authenticate`, `submit` (including the
`maxActive` count and the insert) and `cancel` all run synchronously, with no `await` between the
check and the write. Only `status` (`waitReasons`) and `stats` await a scheduler call, and both are
read-only. The Scheduler and JobActors receive only local messages today.

## Decisions

None recorded yet. The fix path is the user's choice:

- **(a) Fix libeam:** route inbound remote calls and casts through the local mailbox path. This is
  a libeam change, release, and dependency bump.
- **(b) Work around it in cue:** remote-facing actors forward to a local inner actor, or their
  handlers stay synchronous.

Either way, the plan's store-atomic `leaseNext` and pause-and-requeue stay.

## Validation

| Command | Result | Notes |
|---|---|---|
| `npx vitest run packages/daemon/test/libeam-cluster.test.ts` (3 runs) | 5/5 passed each run | Down after SIGKILL: 5018, 5018, 5025 ms |
| `npm run check` | passed | lint, build, 18 files, 141 tests |

## Files Modified

| File | Changes |
|---|---|
| `packages/daemon/test/libeam-cluster.test.ts` | New: five two-node libeam tests |
| `packages/daemon/test/fixtures/libeam-peer.mjs` | New: peer node as a child process |

## Open Questions / Blockers

- Fix path (a) or (b) for remote mailbox bypass. This blocks Phase 1's actor design.

## Next Steps

1. Record the decision on the fix path; if (a), change libeam and bump cue's dependency. The spike
   tests for interleaving then flip to assert serialization.
2. Phase 1: history log and lease split on a single node.

## Commits This Session

- `d4d74cf` docs(journal): M5 plan, replicated-history decision, permission entry update
- `9dbc08e` test(daemon): pin libeam behaviour across two nodes (M5 phase 0)
