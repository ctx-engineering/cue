---
id: ent_01a25f5d-63a4-7e9c-9d64-4b511168bdd7
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: decision
source: manual
title: "Multi-host state: history copied to every node; leases through a hub, or a Raft leader with 3+ voters"
summary: "Every node keeps a local SQLite copy of the append-only history (jobs, events, audit), so reads are local and survive any single node going down. Leases need one authority: with fewer than 3 configured voters it is a configured hub (M5); with 3 or more it is a Raft-elected leader (M6). The mode follows the configured voter count, never live membership."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-10T09:51:25.605Z"
updatedAt: "2026-12-10T09:51:25.605Z"
links:
  - id: lnk_01a25f5d-63a4-76d7-94ba-667d7302e0e6
    fromEntryId: ent_01a25f5d-63a4-7e9c-9d64-4b511168bdd7
    toEntryId: ent_01a1f9ab-c414-7f15-ad3d-94f0ece03c52
    relation: relates_to
    createdAt: "2026-12-10T09:51:25.605Z"
    targetPath: 2026-11-20-05-decision-m1-runtime-shape.md
  - id: lnk_01a25f5d-63a4-7b5d-b5ef-b6c5f3b247c4
    fromEntryId: ent_01a25f5d-63a4-7e9c-9d64-4b511168bdd7
    toEntryId: ent_01a1f79f-d43f-7c04-a099-4b84467d8352
    relation: references
    createdAt: "2026-12-10T09:51:25.605Z"
    targetPath: 2026-11-20-02-decision-libeam-primitives-only.md
---

# Decision: Multi-host state and lease authority

## Context

Planning M5 (entry 18), the user asked whether every node could keep its own SQLite store and
replicate it to the others, with no hub, so that any node can run jobs and the rest carry on when
one goes down. The available hardware is two nodes, N1 and the Mac.

## Options Considered

1. A configured hub owns the only store (the first draft of entry 18).
2. Every node has a full replica, synced eventually, with no coordinator. Two nodes can both lease
   the same queued job, and during a partition they will. That means duplicate runs, commits, PRs
   and spend.
3. A replica on every node plus Raft consensus for every write. Leases are exactly-once and a
   leader is re-elected automatically, but a majority must agree: with 2 nodes, losing either one
   stops leasing.
4. A hybrid: copy the append-only history everywhere, and keep one lease authority. That authority
   is a configured hub below 3 voters, and a Raft-elected leader at 3 or more.

## Decision

Option 4, chosen by the user ("enable leader election and consensus when there are 3 nodes,
otherwise fall back to the M5 proposal").

- History (job records, events, audit, results) is copied to every node's SQLite, merged by
  `(origin node, sequence)`, so copies never conflict. `status`, `list`, `events` and `audit` read
  the local copy.
- Leases, cancels and pauses go through a single authority, which writes them to the history so
  that they are copied too.
- The mode is set by the configured voter list. With fewer than 3 configured voters, the hub
  is a node chosen in config and does not fail over. With 3 or more, the leader is elected
  by Raft, and a majority must be up for new leases. The mode never changes because of who
  is currently reachable.

## Rationale

- Two nodes cannot tell "the peer died" from "the link is down". Continuing as if nothing happened
  means double runs, which is the costliest failure for a coding-agent queue.
- Copying append-only history needs no consensus and delivers what the user wanted from local
  reads and surviving outages.
- Keying the mode to configured voters keeps the system from splitting when the network splits.

## Consequences

- M5: history replication, the hub as lease authority, node-bound pools, runner failover. The hub
  being down stops new leases only; running jobs finish, and every node keeps its history.
- M6: Raft leader election and replicated lease decisions with 3 or more voters. libeam stays
  primitives-only, so Raft lives in cue, or the lease store becomes rqlite. To decide at M6.
- The store separates replicated history from lease state now, so M6 does not need a second
  migration.

## Validation / Evidence

The reasoning is the standard majority-quorum bound, with 2 nodes and partitions. The existing
fenced-lease and single-recovery-path design comes from the M1 decision.

## Follow-Up

- Revise entry 18 (M5 plan) accordingly.
- M6 plan when a third node is available.
