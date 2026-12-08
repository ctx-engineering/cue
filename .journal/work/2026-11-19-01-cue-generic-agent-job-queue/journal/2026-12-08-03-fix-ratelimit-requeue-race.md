---
id: ent_01a2555c-c5b8-71e8-afa9-0d1f25f92cfb
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: implementation
entryNumber: 14
title: "PR #9 merged; fixed a race that re-leased a rate-limited job before its account was paused"
summary: "PR #9 was squash-merged as 57a91bf; the release workflow skipped (RELEASE_ENABLED unset) and CI on main failed one M3 test on Node 24. Cause: the JobActor requeued a rate-limited job before the Scheduler handled the pause, so a tick could lease it again; the Scheduler now pauses and requeues in one handler, on branch fix-ratelimit-requeue-race."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-08T11:14:33.074Z"
updatedAt: "2026-12-08T11:14:33.074Z"
source: manual
metadata:
  codeReferences:
    - path: packages/daemon/src/actors/job.ts
      relation: changes
    - path: packages/daemon/src/actors/scheduler.ts
      relation: changes
    - path: packages/daemon/test/cued.test.ts
      relation: mentions
links:
  - id: lnk_01a2555c-c5d5-7531-a9e6-84441feb5987
    fromEntryId: ent_01a2555c-c5b8-71e8-afa9-0d1f25f92cfb
    toEntryId: ent_01a201f1-fa3e-7def-95e8-a783a1191423
    relation: references
    createdAt: "2026-12-08T11:14:33.074Z"
    targetPath: 2026-11-22-02-m3-routing-harnesses-complete.md
---

# Entry 14: Rate-limit requeue race

## Project Timeline

- Entries 1-8: plan, M0, M1 (PR #1), M3 (PR #2), M4 (PR #3).
- Entries 9-13: CI, namespace and rename, npm release setup, semantic-release, repo hardening (PR #9).
- Entry 14 (this): PR #9 merged; rate-limit requeue race fixed.

## Current State

### Components Status

| Component | Status |
| --- | --- |
| `main` at `57a91bf` (PR #9) | CI failed once: `check (24)` hit the race below; `check (22)` was cancelled as a result |
| release workflow on `main` | skipped, as intended (`RELEASE_ENABLED` unset) |
| Rate-limit requeue | fixed on `fix-ratelimit-requeue-race` (`b977d6a`); not pushed |
| npm 0.1.0 | not published; waiting for this fix to be on `main` |

## Work Done This Session

### Diagnosis

CI run on `main` after the merge: `cued.test.ts > requeues a rate-limited job without spending
an attempt and pauses the account` read `{ status: "leased", attempt: 1 }` after the
`requeued` event, where it expected `queued` / 0. In `JobActor.post()` the event and
`store.requeue()` ran back to back with no await, so the test could not observe a state between
them. The job was really leased again: the pause lives in the Scheduler's in-memory quotas and was
only set when its `rateLimited` cast was handled. A tick between the requeue and that cast leased
the job to the same pool. In production that is one wasted launch into an account that is out of
quota. The bug dates from M3.

### Fix

`JobActor` now only casts `rateLimited(pool, resetsAt, lease)` and stops. The Scheduler's
handler records the pause (memory and `setPoolPause`), requeues with `refundAttempt`, and
appends `requeued`. If the lease was already lost, it appends `requeue-skipped`. Because an
actor runs one handler to completion, no scheduling pass can interleave.

## Validation

| Command | Result | Notes |
| --- | --- | --- |
| `npm run check` | pass | 17 files, 134/134 |
| rate-limit test, 15 runs | 15/15 pass | weak evidence: the old code usually passed locally too; the fix rests on handler ordering |

## Next Steps

1. Push `fix-ratelimit-requeue-race`, PR `fix(daemon): pause the account before requeueing a rate-limited job`, merge once green.
2. Then from `main`: publish 0.1.0 by hand and tag `v0.1.0`.
3. vitest 4 upgrade PR for the dev-dependency alerts.
4. M5 plan.

## Commits This Session

- `b977d6a` fix(daemon): pause the account before requeueing a rate-limited job
