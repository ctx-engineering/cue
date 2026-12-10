---
id: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: plan
entryNumber: 18
title: "Plan: M5 multiple hosts (history copied to every node, hub-held leases, node-bound pools)"
summary: "Plans M5 per the multi-host state decision: every node runs cued with a scheduler and a local SQLite copy of the append-only history (jobs, events, audit), synced over libeam, so reads are local. Leases, cancels and pauses go through one configured hub, which is the authority below 3 voters. Raft election for 3 or more voters is M6. Pools bind to nodes, and job files stay on the runner."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-10T09:16:38.203Z"
updatedAt: "2026-12-10T09:52:00.000Z"
source: manual
links:
  - id: lnk_01a25f3d-89bb-7d6c-8f33-1be500e45e7f
    fromEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    toEntryId: ent_01a1f79f-d442-7f1d-905b-50e47b05e347
    relation: references
    createdAt: "2026-12-10T09:16:38.203Z"
    targetPath: 2026-11-20-01-plan-cue-milestones.md
  - id: lnk_01a25f3d-89bb-7ac5-b60f-5c17437ccc12
    fromEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    toEntryId: ent_01a1f9ab-c414-7f15-ad3d-94f0ece03c52
    relation: references
    createdAt: "2026-12-10T09:16:38.203Z"
    targetPath: ../decisions/2026-11-20-05-decision-m1-runtime-shape.md
  - id: lnk_01a25f3d-89bb-71cf-a9cc-a540aeed93f5
    fromEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    toEntryId: ent_01a1f79f-d440-7e6b-94c2-491746c3037e
    relation: references
    createdAt: "2026-12-10T09:16:38.203Z"
    targetPath: ../decisions/2026-11-20-03-decision-cli-as-libeam-client-node.md
  - id: lnk_01a25f3d-89bb-7aea-8dc7-a98ef19d284d
    fromEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    toEntryId: ent_01a25b89-46eb-7c38-aa86-47ac28b14952
    relation: references
    createdAt: "2026-12-10T09:16:38.203Z"
    targetPath: 2026-12-09-02-claude-permission-options.md
  - id: lnk_01a25f5d-63a5-7313-b3bb-d924deec0c12
    fromEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    toEntryId: ent_01a25f5d-63a4-7e9c-9d64-4b511168bdd7
    relation: references
    createdAt: "2026-12-10T09:52:00.000Z"
    targetPath: ../decisions/2026-12-10-01-decision-m5-replicated-history-hub-leases.md
---

# Entry 18: Plan - M5 multiple hosts

## Project Timeline

- Entries 1-8: plan (entry 1), M0, M1 (PR #1), M2 dropped, M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, `ctx-engineering` namespace, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10).
- Entry 15: 0.1.0 published by hand, `v0.1.0`, automated releases enabled.
- Entry 16: cued on the Mac (`nodeone`); N1 is a libeam client over Tailscale.
- Entry 17: Claude permission options (PR #11); 0.2.0 is the first automated release.
- Entry 18 (this): M5 plan, revised the same day by the multi-host state decision (history on every node; hub leases; Raft at 3+ voters in M6).

## Feature Overview

### Problem Statement

A cue cluster today is one `cued` with one SQLite file. Accounts and harness logins are bound to
machines; the Mac's Claude login lives in its Keychain, for example. So adding capacity or
accounts means a separate queue per machine, each with its own clients, history and budgets.

### Goals

- One queue, several runner machines. A job submitted once runs on whichever node has a pool that
  routing allows, with one history, audit log, set of budgets and set of lanes.
- The M5 checkpoint from entry 1: kill a runner mid-job, its lease expires, and the job is
  requeued exactly once.
- Every node has a local copy of the history, so `cue status/list/events/audit` read locally and
  keep working while any one node, the hub included, is down.
- `cue logs` works wherever the job ran.
- A real deployment: N1 as the hub, the Mac as a runner.

### Non-Goals

- Lease failover. Below 3 voters the hub is configured, and while it is down no new jobs start.
  Running jobs finish, and history stays readable everywhere. Raft election at 3 or more voters is
  M6 (decision 2026-12-10).
- Postgres. The `Store` port keeps it possible later.
- Moving jobs between nodes mid-run, or shared workdirs.
- Migrating existing single-node databases. The Mac's current `~/.cue/data` is abandoned.

## Current State Analysis

### Relevant Existing Code

- `packages/daemon/src/daemon.ts`: one node opens SQLite (`openSqliteStore`), spawns `Scheduler`
  and `Gateway` (named `cue.gateway`), and joins libeam with `seedNodes: []`.
- `packages/daemon/src/actors/scheduler.ts`: polls the store on `tick`/`poke`, calls
  `reclaimExpired`, then `leaseNext` per pool with `available` and `blockedLanes` worked out from
  `activeLaneCounts()` before leasing. Rate quotas live in memory; pauses persist in `pool_state`.
  `adopt()` re-attaches this node's leases (`activeLeases(rt.owner)`).
- `packages/daemon/src/actors/job.ts`: phase machine; writes every phase through fenced store
  calls; renews the lease from `tick` (line 473); tails `paths.stdout` on local disk.
- `packages/store/src/index.ts`: synchronous `Store` (node:sqlite); `fenced()` updates;
  `leaseNext` in one transaction; `finish`/`requeue` clear `lease_owner`, so a finished job has
  no record of its node.
- `packages/daemon/src/actors/gateway.ts`: `logs` reads `jobPaths(rt.config.dataDir, id).stdout`
  locally (line 153); `stats`/`waitReasons` call the one local scheduler.
- libeam 0.3.0: spawn options take `role` and placement (`local`, `round-robin`); the cluster has
  `getMembersByRole` and gossip metadata.

### Patterns to Follow

- The store is the single source of truth: fenced leases, one recovery path (M1 decision).
- Actors run one handler at a time and await it (M1 decision). Slow work goes off the mailbox and
  reports back with a cast.
- Config is validated with zod at boot; adapters validate their own options.

### Integration Points

The `Store` interface, `Runtime.owner`, gateway calls, `cue.yaml` (`node`, `pools`), the CLI's
seed and client settings, and the `cued.test.ts` / `cli.e2e.test.ts` harnesses.

## Proposed Design

### Architecture

Follows the M1 decision (one scheduler per runner, fenced leases) and the multi-host state
decision. All nodes are equal apart from the lease authority:

```
every node:  cued = Gateway "cue.gateway" · Scheduler + JobActors · Replicator · Files actor
             local SQLite: replicated history (jobs, events, audit) + local job files
hub (N1):    also LeaseAuthority "cue.leases" (lease, renew, finish, requeue, cancel, pause)
clients:     join through any node; reads are answered locally, lease-changing calls are forwarded to the hub
```

The authority is chosen by `cluster.hub` in config: the same value on every node, never inferred
from who is reachable. Entry 1's "single-router election" moves to M6 (3 or more voters).

### New Components

- **History log**: every change to a job is an append-only row `(origin, seq, jobId, kind,
  data)`. Each node's `jobs` table is a projection of that log. The lease authority is the only
  writer of lease, finish, requeue and cancel rows, so projections agree everywhere.
- **Replicator** (every node): keeps a vector `{origin: lastSeq}`. On a gossip tick it pulls
  missing rows from peers (`pull(since vector)`) and applies them idempotently. A rejoining node
  catches up the same way.
- **LeaseAuthority** (hub): wraps the fenced SQLite operations as calls. It timestamps leases with
  its own clock and appends the resulting rows to the log.
- **Lease client** (every node): async calls to `cue.leases`, with timeouts. A call that fails
  leaves the lease to expire, which is the existing recovery path.
- **Files actor** per node: `tail(jobId, lines)` and stdout offsets for `logs`, served from that
  node's `dataDir`.

### Modified Components

- `Store` splits into a local `HistoryStore` (synchronous reads and appends) and an async
  `LeaseStore` (local on the hub, remote elsewhere).
- Store-side atomic operations replace caller-side check-then-act:
  - `leaseNext` counts lanes inside its own transaction; this replaces `blockedLanes`.
  - `rateLimited` becomes one call that pauses the pool and requeues the job.
  - The store uses its own `now` for lease expiry and reclaim.
- `jobs.node` column: written by `leaseNext`, kept after `finish`.
- Pools: `node` field. A scheduler only leases pools for its own `node.id`. Config validation
  rejects a pool bound to an unknown node only where that can be known.
- Gateway on every node: reads from the local history; `submit`, `cancel` and pause go to the hub;
  `logs` goes to `cue.files.<job.node>`; `stats` and `waitReasons` fan out to the schedulers.
- Submit while the hub is down: rejected with a clear error, not queued locally, because a local
  queue would be a second lease authority. Revisit in M6.
- `cued` boot: seed from the configured peers, catch up the history, then start the scheduler.
- Client: `CUE_CLIENT_PORT` fixes the CLI's base port, for strict firewalls.

### Data Structures

- `history(origin TEXT, seq INTEGER, job_id, kind, data, at, PRIMARY KEY(origin, seq))`; `jobs`
  becomes its projection, with `jobs.node` kept after finish.
- `cluster: { peers: [host:gossipPort...], hub: <node id> }` in config, identical on every node.
- `pools[].node` (default: the local `node.id`, so single-node configs keep working).

### Key Algorithms / Logic

- Lease: a runner calls `leaseNext({pool, owner: node.id, ttlMs, available})` on the hub. The authority
  checks lanes and preference in one transaction and stamps `expires = hubNow + ttl`.
- Reclaim: only the lease authority reclaims, on its own timer, so expiry uses a single clock.
  Schedulers stop calling `reclaimExpired`.
- Runner death: its leases stop renewing, the hub reclaims them after `leaseTtlSec`, and another
  eligible runner leases each job once. The fence rejects any late write from the dead runner if
  it comes back.
- Hub restart: lease calls fail. JobActors keep their harnesses and retry renewals; history keeps
  replicating between the other nodes. When the hub returns, renewals resume. Leases that expired
  meanwhile are reclaimed by the hub, and their late writes are fenced out.
- Replication: a row's `(origin, seq)` makes applying it idempotent. Projection order is the
  authority's sequence for lease rows and per-origin order for events.

## Implementation Plan

**Phase 0: spike (no product code)**
- [ ] Two-node localhost libeam test. Does a remote `call` from inside a handler block that
      actor's mailbox, as the M1 decision says? Does `ctx.watch`/`down` fire for a remote actor?
      Do `role` and `getMembersByRole` work across nodes?
- Checkpoint: results recorded. If remote handlers interleave, rethink before Phase 1.

**Phase 1: history log and lease split (single node, no behaviour change)**
- [ ] Append-only `history` with the `jobs` projection; split into `HistoryStore` and an async
      `LeaseStore`; update every caller; keep the existing tests green.
- [ ] Atomic `leaseNext` with lanes, atomic pause-and-requeue, store-side `now`, `jobs.node`.
- Checkpoint: `npm run check` green; lane-cap and rate-limit tests still pass.

**Phase 2: replication and the hub authority**
- [ ] Replicator (vector pull), `cluster` config, LeaseAuthority with remote lease clients.
- [ ] Gateway on every node; Files actor; fan-out for `logs`, `stats` and `waitReasons`.
- Checkpoint: a localhost test with three nodes (hub plus two), each with its own pool. Jobs route
  to the right node; every node's `list` and `events` match; `logs` works for each job.

**Phase 3: failure semantics**
- [ ] Kill a runner mid-job: the job is requeued exactly once and finishes on the other runner;
      the dead runner's late writes are rejected.
- [ ] Hub restart with jobs running: the jobs finish and none is duplicated; non-hub nodes keep
      serving reads.
- [ ] A node offline while jobs finish catches up when it returns.
- Checkpoint: the M5 checkpoint test passes repeatedly (at least 20 runs).

**Phase 4: real deployment and docs**
- [ ] `CUE_CLIENT_PORT`. README "Multiple hosts" section. Example configs for a hub and a runner.
- [ ] N1 as the hub and runner, the Mac as a runner; a real job from a client; take the Mac
      down and back up and check it catches up.
- Checkpoint: a `feat` release; the N1 and Mac deployment runs a real Claude job on the Mac.

## Testing Strategy

Unit tests for the store's atomic operations, including lane caps under two concurrent leasers.
Multi-node tests on localhost ports in `packages/daemon/test` (hub plus runners, fake harness).
The kill-runner test checks the event history (one `lease-expired`, then one `leased`). E2E tests
use the real binaries. A manual check on N1 and the Mac over Tailscale.

## Edge Cases and Error Handling

- Clock skew between nodes: leases use only the hub's clock.
- A partitioned runner keeps writing after expiry: fenced writes fail, and its JobActor kills the
  harness (as it does today on `StaleLeaseError`).
- Job files after a runner is removed: `logs` reports that the node is unreachable, not empty logs.
- Two nodes with the same `node.id`: refuse to start (check membership or the store).
- A pool bound to a node that never joins: its jobs wait with a clear wait reason.
- Store calls slower than the lease TTL / 2: the renew margin may need tuning (`leaseTtlSec`).

## Open Questions

1. Should a node with no pools (a client-only machine) still keep a history copy? Proposed:
   optional, with `history: replica | none`.
2. History retention and compaction (events grow without bound). Proposed: defer, but keep `seq`
   per origin so that pruning only needs a low-water mark later.

## Next Steps

1. Phase 0 spike on a branch (libeam behaviour across nodes), then Phase 1.
2. M6 plan (Raft leader election and lease consensus at 3 or more voters) when a third node is
   available.
