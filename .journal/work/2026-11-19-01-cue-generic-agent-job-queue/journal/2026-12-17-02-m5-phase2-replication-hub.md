---
id: ent_01a282b7-83e8-762e-b79d-e6c75d01eadf
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 29
title: "M5 phase 2: history replication, the hub lease authority and hub-outage handling; blocked on a fourth libeam bug (registry past two nodes)"
summary: "Phase 2 is written and committed locally on m5-phase2-replication: gap-free history replication, the hub's lease authority, per-node gateways and CLI discovery. Jobs now ride out an unreachable hub: steps are retried and the runner self-fences after a TTL. The three-node tests pass only with a local libeam patch: from 0.5.1 to at least 0.5.3, a third node's join stops registry updates, so runners never find cue.leases."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-17T06:36:34.666Z"
updatedAt: "2026-12-17T10:08:38.000Z"
source: manual
metadata:
  codeReferences:
    - path: packages/store/src/index.ts
      relation: changes
    - path: packages/core/src/config.ts
      relation: changes
    - path: packages/daemon/src/actors/leases.ts
      relation: changes
    - path: packages/daemon/src/actors/cluster.ts
      relation: changes
    - path: packages/daemon/src/actors/gateway.ts
      relation: changes
    - path: packages/daemon/src/actors/scheduler.ts
      relation: changes
    - path: packages/daemon/src/actors/job.ts
      relation: changes
    - path: packages/daemon/src/daemon.ts
      relation: changes
    - path: packages/cli/src/client.ts
      relation: changes
    - path: packages/daemon/test/multihost.test.ts
      relation: changes
links:
  - id: lnk_01a282b7-83ea-7678-8ba0-52df269c8226
    fromEntryId: ent_01a282b7-83e8-762e-b79d-e6c75d01eadf
    toEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    relation: references
    createdAt: "2026-12-17T06:36:34.666Z"
    targetPath: 2026-12-10-01-plan-m5-multi-host.md
  - id: lnk_01a282b7-83ea-76d7-aba4-01e878c873cc
    fromEntryId: ent_01a282b7-83e8-762e-b79d-e6c75d01eadf
    toEntryId: ent_01a27ed3-d055-73c9-b0a7-7a26b5209c9c
    relation: references
    createdAt: "2026-12-17T06:36:34.666Z"
    targetPath: 2026-12-16-03-m5-phase1-released-0-3-0.md
---

# Entry 29: M5 phase 2, replication and the hub; blocked on libeam registry

## Project Timeline

- Entries 1-17: plan, M0-M4, CI and releases, cued on the Mac, permission options; 0.2.0 released.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entries 19-24: Phase 0 spike, then Phase 1 on libeam 0.4.0 → 0.5.1 (three libeam bugs fixed upstream).
- Entries 25-26: #12 and #13 merged; 0.2.1 and 0.3.0 released.
- Entries 27-28: another session's agent-messaging spike and plan (not covered here).
- Entry 29 (this): Phase 2 written; three-node checkpoint green only with a local libeam patch; fourth libeam bug briefed.

## Current State

- Branch `m5-phase2-replication`, from `main` plus the local journal commit `84fc253`. Commits `0091483` (store), `8d2cbf3` (daemon) and `d88bf37` (hub-outage handling). Not pushed: CI would fail until libeam is fixed.
- Single node: unchanged behaviour. The full suite passes: 20 files, 168 tests, run against the patched libeam.
- The patch to `node_modules/libeam` was removed again. Without it, `multihost.test.ts` fails with "timed out waiting for hub reachable", as expected.

## Work Done This Session

### Store (`0091483`)

- `applyHistory` is gap-free. It records a row only when its seq is the next one for that origin, ignores rows of its own origin, and holds back an event until its job's row is held. It loops in passes, so one batch can deliver a job row and its events in any order.
  - This settles the Phase 1 question about the `events.job_id` foreign key without a schema change.
- `historyAfter(vector, limit)` returns every origin's rows that a peer lacks.
- `activePoolCounts()` gives leased and running jobs per pool.
- An event and its history row share one timestamp, and so do an audit record and its row. Before, replicas showed event times 1 ms apart.
- New tests: a gap never gets applied, own-origin rows are ignored, an event waits for its job's row, and `historyAfter` serves every origin.

### Config

- `cluster { hub, peers, syncIntervalMs = 500, leaseTimeoutMs = 5000 }` and `pools[].node`. A pool's node defaults to the local `node.id`, so single-node configs keep working. Without `cluster`, a pool bound to another node is rejected.
- `poolNode()` and `hubNode()` helpers.

### Daemon (`8d2cbf3`)

- **LeaseAuthority** (`cue.leases`, hub only), in `actors/leases.ts`:
  - Its handlers are synchronous and never call out, so no call cycle can reach it.
  - Inputs are checked with zod.
  - The hub's clock replaces the caller's `now` for `leaseNext`, `renewLease` and `reclaimExpired`.
  - It refuses a `leaseNext` for a pool not bound to the caller.
  - Every reply carries the hub's rows after the caller's hub seq. A stale lease comes back as data and is rebuilt as `StaleLeaseError`.
- **remoteLeaseStore**, on every node except the hub: it applies the reply's rows before resolving. If the hub can't be reached or doesn't answer in time, it throws `LeaseUnavailableError`.
- **HistoryServer** (`cue.history:<node>`, serves pulls without calling out), **FilesServer** (`cue.files:<node>`, a job's stdout) and **Replicator** (pulls from each daemon on every `syncIntervalMs` tick, then pokes the scheduler). They live in `actors/cluster.ts`. Actor names and `CUED_ROLE` live in `protocol.ts`, so the CLI can import them.
- **Boot**:
  - Daemons join with role `cued`, and the hub also gets role `hub`.
  - The configured `cluster.peers` are the seeds.
  - The node catches up its history (bounded by `leaseTimeoutMs`) before the scheduler starts.
  - Each node registers its gateway as `cue.gateway:<node>`; the hub also keeps `cue.gateway` for 0.3.0 CLIs.
- **Scheduler**:
  - Leases only its own pools, and only the hub reclaims expired leases.
  - A pass that finds the hub unreachable ends quietly.
  - Pools on other nodes count as available, for routing preference, when the replicated history shows them enabled, below concurrency, not paused and within budget. Their rate quotas are not known here.
  - `waitReasons(id)` became `poolReasons(job)`, which covers this node's pools only.
- **Gateway**:
  - Submit pokes the scheduler of every node that runs a candidate pool.
  - Submit and cancel turn `LeaseUnavailableError` into a GatewayError: "needs the hub (X), which is unreachable; try again later (cause)".
  - `logs` is read through the `cue.files` of the node that ran the job.
  - Status gets its lane reasons from the local store and its pool reasons from each node; a node that doesn't answer gives the new `node-unreachable` reason.
  - `stats` merges every node's scheduler stats and lists the nodes that didn't answer in `unreachable`.
- **JobActor**:
  - Renewal is timed by the runner's own clock (`renewedAt`), never compared with the hub's `expiresAt`.
  - On `LeaseUnavailableError` it records `lease-unavailable` and keeps going, instead of finalizing the job as failed.
- **CLI**: it pings the per-node gateways, the one it joined through first. It falls back to `cue.gateway` after 1 s, which also covers daemons older than 0.4.

### Hub outage handling (`d88bf37`, after the advisor's review)

- Before this fix, `guard` caught `LeaseUnavailableError` from any step and dropped the step. A failed `setPhase` or `finish` then left the job leased forever while ticks kept renewing it.
- Now:
  - **Retry:** the failed step is remembered and run again on a later tick. Each step's first lease call comes before its side effects.
  - **Exit as a step:** a harness exit is its own `exited` step, so `post` can be retried too.
  - **Ticks keep working:** a tick still tails output and enforces cancel and timeout while the hub is away.
  - **One event:** an outage records one `lease-unavailable` event.
  - **Self-fence:** after a full TTL without renewal, the runner SIGKILLs its harness and records `lease-lost` with "not renewed within the lease TTL". The plan's partitioned-runner case relies on this.
- `adopt()` retries on a later tick when the hub isn't reachable yet, which is typical right after a runner boots.
- `CuedOptions.wrapLeases` is a test hook. `LeaseAuthority`, `LeaseUnavailableError` and `remoteLeaseStore` are now exported.
- New `test/leases.test.ts` (7 tests).
  - Lease contract, without gossip: the reply's rows are applied before the call resolves; the hub's clock wins over the caller's `now: 0`; pool binding is enforced; a fenced-out write comes back as `StaleLeaseError`; an unreachable authority gives `LeaseUnavailableError`.
  - Outage, with a single node and a wrapped lease store: the first `setPhase(run)` and the first `finish` fail, and the job still succeeds with attempt 1, one `started` and two `lease-unavailable` events. When every renewal of attempt 1 fails, it is killed and attempt 2 succeeds.
- `multihost.test.ts` gained a cross-node cancel: a job on runner-b, cancelled through the hub's gateway, ends `cancelled` on runner-b with a `killing` event. It passes 3/3 with the patch.

### Fourth libeam bug: registry updates stop past two nodes

- With three systems, the joiners never see another node's registered names; with two, they see them in about 1 s. Reproduced in plain libeam with `/root/wrk/libeam/.reg3-repro.mjs`.
- Cause:
  - `createDistributedSystem` calls `transport.updatePeers([[newPeer, addr]])` on every join.
  - `ZeroMQTransport.updatePeers` treats that argument as the complete list. It removes the other peers and calls `subSocket.unsubscribe()` with no topic, which drops the `registry:updates` subscription for good.
- Local check: changing only the join handler to pass every live peer fixes it. All names arrive within 1 s, and the cue checkpoint test passes 3/3.
- Brief: `/root/wrk/libeam/.brief-registry-third-node.md` (git-excluded). It asks for one consistent `updatePeers` meaning, a per-peer disconnect, three-node tests, and a release.
  - The `unsubscribe()` claim is marked as likely but unverified.
  - libeam 0.5.3 had already been released by then; the repro still fails on 0.5.3.
  - With the user's approval, the brief was sent by cross-session message to the libeam session. Its prompt box held the user's own unsent text, "fix the pub port bug too", which was left untouched.
- This is the third libeam bug that two-node tests missed: entries 19-20 and 23-24 were the others.

## Decisions

From the advisor review before coding, within the accepted plan:
- Lease replies return the hub's rows after the caller's seq, and the caller applies them before acting.
- Pulls are served by a separate actor that never calls out.
- Renewal is timed by the runner's own clock.
- The hub's plain `cue.gateway` name is kept for older clients.

Deferred explicitly:
- `history: none` for nodes that only submit (not needed for the checkpoint).
- Pruning old history (as proposed in entry 26).

## Validation

| Command | Result | Notes |
|---|---|---|
| `npx vitest run packages/store` | passed | 60 tests, then included in the full run |
| `multihost.test.ts`, unpatched libeam 0.5.1 | failed | "timed out waiting for hub reachable" |
| `multihost.test.ts`, libeam with the join handler patched | 3/3 passed | 2 tests: three-node checkpoint; a runner without its hub refuses submits |
| `npm run check` with the patch | passed | lint, build, 19 files, 160 tests |
| `npx vitest run packages/daemon/test/leases.test.ts` | passed | 7 tests |
| `multihost.test.ts` with the patch, 3 runs | 3/3 passed | 3 tests, including the cross-node cancel |
| `npm run check` with the patch, after `d88bf37` | passed | 20 files, 168 tests |
| repro against npm libeam 0.5.3 | still fails | joiners never see other nodes' names |
| plain-libeam reproduction | 3 nodes: joiners never see names; 2 nodes: 1 s | patched join handler: every name within 1 s |

## Open Questions / Blockers

- Blocked on a libeam release with the registry fix: 0.5.3 doesn't have it.
- If adoption is delayed past the TTL, the hub reclaims the job, the renewal comes back stale, and the detached harness from before the restart keeps running. This was already true on a single node.
- Nonces are stored per node, so a signed request could be replayed once at another daemon's gateway within the clock-skew window.
- A lease call that times out may still have been applied by the hub, for example a submit whose job then exists. The existing recovery path covers leases; for submits it can mean a job the client was told failed.
- Event `seq` is local to each node, so `events --afterSeq` stays consistent only against one node.
- `maxActive` counts unfinished jobs on the local copy, which can briefly lag.

## Next Steps

1. When libeam releases the fix: update cue, run `npm run check` (unpatched), push, and open the Phase 2 PR.
2. Phase 3: failure semantics.
   - Kill a runner mid-job: the job is requeued once.
   - Hub restart.
   - A node that was offline catches up.
   - The checkpoint must pass at least 20 times.
   - Duplicate `node.id` detection.
3. Phase 4: the N1 and Mac deployment, and docs.

## Commits This Session

- `0091483` feat(store): gap-free history replication between stores
- `8d2cbf3` feat(daemon): several daemons share one queue through a hub
- `d88bf37` fix(daemon): ride out an unreachable hub without stranding or duplicating a job
