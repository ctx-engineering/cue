---
id: ent_01a27a96-02d1-70a2-a2c0-8a31e09e9313
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 22
title: "M5 phase 1 done: libeam 0.5.0 awaits async casts, async LeaseStore split committed"
summary: "libeam 0.5.0 awaits async onCast handlers one at a time, so cue is bumped and the spike pins two async casts and a later call running in order. The async LeaseStore split is committed and npm run check passes (153 tests), which completes M5 Phase 1. Both branches are still unpushed."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-15T16:43:01.202Z"
updatedAt: "2026-12-15T16:43:01.202Z"
source: manual
metadata:
  codeReferences:
    - path: packages/daemon/package.json
      relation: changes
    - path: packages/cli/package.json
      relation: changes
    - path: packages/daemon/test/libeam-cluster.test.ts
      relation: changes
    - path: packages/store/src/index.ts
      relation: changes
    - path: packages/daemon/src/runtime.ts
      relation: changes
    - path: packages/daemon/src/actors/job.ts
      relation: changes
    - path: packages/daemon/src/actors/scheduler.ts
      relation: changes
    - path: packages/daemon/src/actors/gateway.ts
      relation: changes
links:
  - id: lnk_01a27a96-02d2-7071-a419-cd0c44c48a4a
    fromEntryId: ent_01a27a96-02d1-70a2-a2c0-8a31e09e9313
    toEntryId: ent_01a279cd-c759-7429-aa7a-8eb601cd7d7d
    relation: references
    createdAt: "2026-12-15T16:43:01.202Z"
    targetPath: 2026-12-15-02-m5-phase1-history-and-async-casts.md
---

# Entry 22: M5 phase 1 done, libeam 0.5.0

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
- Entry 21: Phase 1 steps 1 and 2 (store-side lane caps, history log v5); step 3 blocked on unawaited async casts.
- Entry 22 (this): libeam 0.5.0 awaits async casts; step 3 committed; Phase 1 done.

## Current State

### Components Status

- Branch `m5-phase1-history` (stacked on `m5-phase0-libeam-spike`) holds all of Phase 1. Neither branch is pushed.
- `npm run check` passes: lint, build, 18 files, 153 tests.

## Work Done This Session

### libeam 0.5.0

- Released from the libeam session (`32593af fix(actor)!: await async onCast handlers of functional actors`):
  - `createActor`'s `handleCast` returns the handler's result, so `processMailbox` awaits it and routes a rejection to the supervisor.
  - `_syncLocalCast` no longer runs an async handler twice: it keeps the actor locked until the promise settles, and declines when messages are already queued.
- cue pins `libeam` 0.5.0 in `packages/daemon` and `packages/cli` (`900b83a`).
- New spike test: two casts to an async `holdCast` handler followed by a call log `cast:start, cast:end, cast:start, cast:end, ping`.

### Step 3: async `LeaseStore` split (`8481219`)

- Committed as described in entry 21. The two `cued.test.ts` failures ("cancels queued and running jobs", "respects pool concurrency") pass on 0.5.0 without cue changes.

## Validation

| Command | Result | Notes |
|---|---|---|
| `npx vitest run packages/daemon/test/libeam-cluster.test.ts` | passed | 6 tests, including the new async-cast test |
| `npm run check` | passed | exit 0; 18 files, 153 tests |

## Files Modified

| File | Changes |
|---|---|
| `packages/daemon/package.json`, `packages/cli/package.json`, `package-lock.json` | libeam 0.5.0 |
| `packages/daemon/test/libeam-cluster.test.ts` | async cast serialization test |
| `packages/store/src/index.ts`, `packages/daemon/src/**` | async `LeaseStore` split (entry 21) |

## Open Questions / Blockers

- For Phase 2: `events.job_id REFERENCES jobs(id)` may reject an event row that reaches a replica before its job row.

## Next Steps

1. With the user's go-ahead: push `m5-phase0-libeam-spike` and open its PR (a `fix(deps)` patch, now superseded in its libeam pin by Phase 1's 0.5.0), then the Phase 1 PR.
2. Phase 2: history replication and the hub lease authority.

## Commits This Session

- `900b83a` fix(deps): libeam 0.5.0, async cast handlers are awaited one at a time
- `8481219` refactor(daemon): async LeaseStore split from the history store
