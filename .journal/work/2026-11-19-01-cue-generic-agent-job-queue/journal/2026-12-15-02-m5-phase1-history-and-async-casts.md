---
id: ent_01a279cd-c759-7429-aa7a-8eb601cd7d7d
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 21
title: "M5 phase 1: store-side lane caps and pauses, history log (schema v5); async split blocked on libeam casts"
summary: "Phase 1 steps 1 and 2 are committed. leaseNext enforces lane caps and stored pauses inside its transaction, and pauseAndRequeue is atomic. Every job, pause, event and audit change appends an (origin, seq) history row, so a replica rebuilds identical tables. The v4 migration backfills history and jobs.node, checked on a copy of the Mac's database. Step 3, the async LeaseStore split, is written but uncommitted: functional actors in libeam 0.4.0 don't await async cast handlers, so scheduling passes overlapped."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-15T13:04:18.777Z"
updatedAt: "2026-12-15T13:04:18.777Z"
source: manual
metadata:
  codeReferences:
    - path: packages/store/src/index.ts
      relation: changes
    - path: packages/store/test/store.test.ts
      relation: changes
    - path: packages/daemon/src/actors/scheduler.ts
      relation: changes
    - path: packages/daemon/src/daemon.ts
      relation: changes
links:
  - id: lnk_01a279cd-c759-736f-be5f-c3998a40f2f1
    fromEntryId: ent_01a279cd-c759-7429-aa7a-8eb601cd7d7d
    toEntryId: ent_01a25f3d-89b9-7679-8d2a-2684e61b80f4
    relation: references
    createdAt: "2026-12-15T13:04:18.777Z"
    targetPath: 2026-12-10-01-plan-m5-multi-host.md
  - id: lnk_01a279cd-c759-7ba1-a29f-40aa9030fff6
    fromEntryId: ent_01a279cd-c759-7429-aa7a-8eb601cd7d7d
    toEntryId: ent_01a279c2-d1a6-76d9-a6da-217b45478d42
    relation: references
    createdAt: "2026-12-15T13:04:18.777Z"
    targetPath: 2026-12-15-01-libeam-0-4-0-remote-mailbox.md
---

# Entry 21: M5 phase 1, history log; async split blocked on libeam casts

## Project Timeline

- Entries 1-8: plan (entry 1), M0, M1 (PR #1), M2 dropped, M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, `ctx-engineering` namespace, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14: rate-limit requeue race fixed (PR #10).
- Entry 15: 0.1.0 published by hand, `v0.1.0`, automated releases enabled.
- Entry 16: cued on the Mac (`nodeone`); N1 is a libeam client over Tailscale.
- Entry 17: Claude permission options (PR #11); 0.2.0 is the first automated release.
- Entry 18: M5 plan (history on every node; hub leases; Raft at 3+ voters in M6).
- Entry 19: M5 phase 0 spike; remote calls bypassed the libeam mailbox.
- Entry 20: libeam 0.4.0 fixes it; cue bumped (`m5-phase0-libeam-spike`).
- Entry 21 (this): Phase 1 steps 1 and 2 committed; step 3 blocked on a second libeam bug (async casts not awaited).

## Current State

### Components Status

- Branch `m5-phase1-history`, stacked on `m5-phase0-libeam-spike`. Neither branch is pushed.
- Committed: `21adfc9` (step 1) and `1f7e2ee` (step 2). `npm run check` passed after each: 147, then 152 tests.
- Not committed: step 3, the async lease split. 2 tests fail in `cued.test.ts` ("cancels queued and running jobs", "respects pool concurrency") until libeam awaits async cast handlers.

## Work Done This Session

### Step 1: operations made atomic in the store (`21adfc9`)

- `LeaseQuery.lanes` (the configured `LaneLimit`s) replaces `blockedLanes`. `leaseNext` counts leased and running jobs per lane inside its own transaction, and returns null while the pool's stored pause lasts past `now`.
- `pauseAndRequeue` records the pause and requeues the job, with the attempt refunded, in one transaction. A stale lease keeps the pause and throws `StaleLeaseError` after the commit.
- The scheduler no longer has `blockedLanes` or a running lane tally, and its `rateLimited` handler uses `pauseAndRequeue`.

### Step 2: history log, schema v5 (`1f7e2ee`)

- New table `history(origin, seq, at, kind, job_id, data)`, with primary key `(origin, seq)` and kinds `job | pause | event | audit`. Each row is appended in the same transaction as the change it records.
- A `job` row holds the job's full state as JSON, except `lease_expires` and `runtime`. `renewLease`, `setRuntime` and nonces write no rows.
- New store API: `origin`, `readHistory`, `historyVector`, and `applyHistory` (idempotent, applied through `INSERT OR IGNORE`). Options: `origin` (the node id; the daemon passes `config.node.id`) and a clock `now`.
- `tx()` is re-entrant: an inner call joins the transaction already open.
- `jobs.node` is set by `leaseNext` and kept after the job finishes.
- The v4 → v5 migration adds `node`, sets it to `COALESCE(lease_owner, origin)` for every job that was ever leased (before M5 every job ran on the store's own node), and backfills history rows from jobs, pauses, events and audit.
- Tests:
  - The v4 schema is frozen as literal DDL (`V4_SCHEMA`); v3 is derived from it.
  - A v4 migration test.
  - A replay test: one of every change, then `applyHistory` into a fresh store gives the same jobs, events, audit, pauses and lane counts.
  - Renewals and runtime stay out of the history.
  - Apply is idempotent and works from a partial prefix; each origin's seq runs 1..n without gaps.
  - `jobs.node` is kept after finish.
- Checked on real data: a backup copy of the Mac's `~/.cue/data/cue.db` (5 jobs, 39 events, 5 audit records) migrated in the scratchpad. The history backfilled; a replica rebuilt from it matched jobs, events and audit; every job got `node = cued-nodeone`. The Mac's database itself was only read.

### Step 3: async `LeaseStore` split (uncommitted)

- `@cue/store` gains:
  - `LeaseStore`, the async interface for `insertJob`, `leaseNext`, `renewLease`, `setPhase`, `finish`, `requeue`, `pauseAndRequeue`, `requestCancel`, `reclaimExpired` and `setPoolPause`.
  - `LEASE_METHODS`.
  - `HistoryStore = Omit<Store, lease methods>`.
  - `localLeaseStore(store)`.
- `Runtime.store` is typed `HistoryStore` and `Runtime.leases` is the `LeaseStore`, so the compiler rejects any job-state write that bypasses the lease side.
- Converted to async:
  - The JobActor's phase functions and `guard`.
  - The scheduler's `spawnJob`, `adopt` and `schedule`. `adopt` is now the first cast the scheduler sends itself.
  - The gateway's `submit` and `cancel`.

### Second libeam bug: async cast handlers are not awaited

- `createActor`'s `handleCast` calls the handler and discards its return value (`dist/create_actor.js:151` in 0.4.0). `processMailbox` therefore never awaits it.
- Reproduced: three casts to an actor whose handler awaits 50 ms ran with `maxConcurrent` 3.
- In cue, two `poke` casts started overlapping scheduling passes, so a pool with concurrency 1 ran two jobs.
- `handleCall` and `handleInfo` already return the handler's result.
- cue 0.2.0 is not affected: every cast handler on `main` is synchronous.
- The entry 19 spike only covered calls. The M1 rule ("handlers run one at a time and are awaited") was never true for async cast handlers.
- Brief for the libeam session: `/root/wrk/libeam/.brief-async-cast.md` (git-excluded). It asks for:
  - `handleCast` to return the handler's result;
  - rejected handlers to be routed to the supervisor;
  - no double execution through `_syncLocalCast`'s fall-back to enqueueing;
  - tests, and a 0.5.0 release.

## Decisions

Implementation choices from the advisor review before Phase 1, within the accepted plan:

- History rows carry the full job state, not deltas, so replicas never repeat state-transition logic.
- One schema bump (v4 → v5) covers the history and `jobs.node`. Events and audit records are history rows too, so Phase 2 replicates a single log; the local `events.seq` and `afterSeq` that clients see are unchanged.
- The async split comes last, so step 1's behaviour changes stay separate from the mechanical churn.

## Validation

| Command | Result | Notes |
|---|---|---|
| `npm run check` after step 1 | passed | 147 tests |
| `npm run check` after step 2 | passed | 152 tests |
| Migration check on a copy of the Mac DB | matched | 5 jobs, 39 events, 5 audit; node backfilled |
| `npm run check` with step 3 | failed | 2 `cued.test.ts` failures from unawaited async casts |
| Standalone async-cast reproduction | `maxConcurrent` 3 | expected 1 |

## Open Questions / Blockers

- Step 3 waits on libeam awaiting async cast handlers (0.5.0).
- For Phase 2: `events.job_id REFERENCES jobs(id)`. An event row from a runner could reach a replica before the hub's job row, and the foreign key would reject it. Apply order, or the constraint, needs handling.

## Next Steps

1. Fix libeam (brief above), release, bump cue, and add a spike test for awaited async casts.
2. Commit step 3, then `npm run check`; Phase 1 is done.
3. Push `m5-phase0-libeam-spike` as its own PR (a `fix(deps)` patch), then Phase 1.

## Commits This Session

- `21adfc9` refactor(store): lane caps and rate-limit pauses enforced inside the store
- `1f7e2ee` feat(store): append-only history with jobs as its projection (schema v5)
