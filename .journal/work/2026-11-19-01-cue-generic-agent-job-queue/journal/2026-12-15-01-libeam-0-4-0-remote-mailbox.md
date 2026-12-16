---
id: ent_01a279c2-d1a6-76d9-a6da-217b45478d42
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 20
title: "libeam 0.4.0: remote calls go through the mailbox; M5 phase 0 checkpoint cleared"
summary: "The mailbox bypass found in entry 19 was fixed upstream in libeam 0.4.0, done in a separate session in /root/wrk/libeam. cue now depends on libeam 0.4.0, and the two-node spike asserts serialization: a call cycle across nodes blocks until it times out, and concurrent remote calls run one after the other. The M1 one-handler-at-a-time rule holds for remote senders, so Phase 1 can start."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-15T12:52:20.518Z"
updatedAt: "2026-12-15T12:52:20.518Z"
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
  - id: lnk_01a279c2-d1a6-7096-8063-0d7c816fdcb1
    fromEntryId: ent_01a279c2-d1a6-76d9-a6da-217b45478d42
    toEntryId: ent_01a26017-f2a2-76b2-8771-65ae60f48345
    relation: references
    createdAt: "2026-12-15T12:52:20.518Z"
    targetPath: 2026-12-10-02-m5-phase0-libeam-spike.md
---

# Entry 20: libeam 0.4.0, remote calls go through the mailbox

## Project Timeline

- Entries 1-8: plan (entry 1), M0, M1 (PR #1), M2 dropped, M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, `ctx-engineering` namespace, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10).
- Entry 15: 0.1.0 published by hand, `v0.1.0`, automated releases enabled.
- Entry 16: cued on the Mac (`nodeone`); N1 is a libeam client over Tailscale.
- Entry 17: Claude permission options (PR #11); 0.2.0 is the first automated release.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entry 19: M5 phase 0 spike; remote calls bypassed the libeam mailbox.
- Entry 20 (this): the upstream fix shipped in libeam 0.4.0; cue bumped and the spike flipped.

## Current State

### Components Status

- Branch `m5-phase0-libeam-spike` (not pushed): journal commits, the spike, and the libeam bump.
- Phase 0 is complete; its checkpoint is cleared. Phase 1 is next.

## Work Done This Session

### Upstream fix (libeam)

- The fix used option (a) from entry 19. The user ran a separate Claude session in `/root/wrk/libeam` (rex session `libeam`, djournal installed with colocated sync), from a brief written here.
- libeam PR #1 merged as `f46a126`, "fix(system)!: route inbound remote calls and casts through the actor mailbox", and was released as 0.4.0 on npm.
- Before the release, cue was validated against a local build of libeam `main`, and then again against the published package.

### cue

- `libeam` is pinned to `0.4.0` in `packages/daemon` and `packages/cli`; the lockfile resolves to the registry tarball.
- `libeam-cluster.test.ts` now asserts the BEAM-like behaviour:
  - A call cycle across nodes rejects with a timeout, and the queued `ping` runs afterwards (`cycle:start, ping`).
  - Two concurrent remote calls produce `hold:start, hold:end, hold:start, hold:end`.

## Decisions

- Option (a) from entry 19, fixing libeam itself, was the user's choice. The M1 runtime decision's rule ("handlers run one at a time and are awaited") now holds for remote senders too.
- A call cycle across nodes now deadlocks until a timeout, so M5 actors must not call back into a caller that is waiting on them.
- The store-atomic `leaseNext` and pause-and-requeue from the plan stay as defence in depth.

## Validation

| Command | Result | Notes |
|---|---|---|
| `npx vitest run packages/daemon/test/libeam-cluster.test.ts` (3 runs, local 0.4.0 build) | 5/5 passed each run | |
| `npm run check` (local 0.4.0 build) | passed | 18 files, 141 tests |
| `npm run check` (registry 0.4.0) | passed | 18 files, 141 tests |

## Files Modified

| File | Changes |
|---|---|
| `packages/daemon/package.json`, `packages/cli/package.json`, `package-lock.json` | libeam 0.3.0 → 0.4.0 |
| `packages/daemon/test/libeam-cluster.test.ts` | Cycle and fan-in tests assert serialization |

## Next Steps

1. Push the branch and open a PR. Merging gives a `fix(deps)` patch release.
2. Phase 1: the history log and the lease split, on a single node.

## Commits This Session

- `c9b63d3` fix(deps): libeam 0.4.0, remote calls go through the actor mailbox
