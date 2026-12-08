---
id: ent_01a25237-778e-76a1-a24f-57a512712294
workItemId: wi_01a1f564-641f-7c6c-972f-5757c4fb6fef
entryType: decision
title: "Publish under the ctx-engineering namespace (npm @ctx-engineering, GitHub org ctx-engineering)"
summary: "cue will publish as @ctx-engineering/* on npm under the ctx-engineering GitHub org, matching the user's ctx.engineering domain with the dot as a hyphen. Both orgs were created on 2026-12-07; the CLI package is now @ctx-engineering/cue, the internal packages stay private @cue/*, and the repo lives at ctx-engineering/cue."
createdBy: "45464946+AlexandruCalinica@users.noreply.github.com"
createdAt: "2026-12-07T20:34:56.000Z"
updatedAt: "2026-12-07T20:44:51.504Z"
source: manual
metadata:
  codeReferences:
    - path: packages/
      kind: directory
      relation: mentions
---

# Decision: ctx-engineering namespace

## Context

CI only checks code; nothing publishes. The packages are `@cue/*`, `private: true`, version
`0.0.0`. `@cue/*` is a placeholder, and the plain npm name `cue` belongs to an unrelated
package. A real scope is needed before any release. The user owns the domain `ctx.engineering`.

## Options Considered

- `@ctx.eng`: short, but matches neither the domain nor any GitHub org.
- `@ctx.engineering`: matches the domain exactly, but GitHub org names cannot contain dots, and
  it is unconfirmed whether npm allows a dot in an org name. npm's package-name validator does
  accept it.
- `@ctx-eng` / `@ctxeng`: valid everywhere, but both GitHub logins are taken by other accounts.
- `@ctx-engineering`: the domain with the dot as a hyphen; the GitHub login was free.

## Decision

Use `ctx-engineering` everywhere: npm scope `@ctx-engineering`, GitHub org `ctx-engineering`,
with `ctx.engineering` for the website and docs (e.g. `cue.ctx.engineering`).

## Rationale

One handle that is valid on npm, GitHub and other registries and reads as the owned domain.
The longer name costs little: only the CLI install command and docs show it to users.

## Consequences

- Update (same day, user choice): only the CLI was renamed, `@cue/cli` to `@ctx-engineering/cue`
  (commit `1d23875`). The five internal packages stay private `@cue/*`; publishing
  `@ctx-engineering/cue` later means bundling them into it, and adding a `cued` bin to it.
  The other options, all six packages as `@ctx-engineering/cue-*` or `@ctx-engineering/<name>`,
  were not chosen.
- The user moved the repository to `ctx-engineering/cue`; the local `origin` now points there.

## Validation / Evidence

- `gh api users/ctx-engineering` returns type Organization, created 2026-12-07T20:34:13Z.
- The npm org was reported created by the user; npmjs.com blocked an automated check.

## Follow-Up

- Verify `ctx.engineering` on the GitHub org.
- After M5: release workflow (tag-triggered, `npm publish --provenance`) that bundles the internal
  packages into `@ctx-engineering/cue` and ships both `cue` and `cued`.
