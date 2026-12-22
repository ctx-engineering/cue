# cue

A generic job queue for coding agents. Clients submit jobs; `cued` routes each one to a
harness (Claude Code, Codex CLI, Cursor agent, ...) and account by rules, runs it headless in an
isolated process tree, and records every state change in SQLite. Built on
[libeam](https://github.com/AlexandruCalinica/libeam), an Erlang/OTP-style actor system for TypeScript.

> **Status: M4 (identity and safety) done.** `cued` runs Claude Code and Codex CLI jobs on one
> host: SQLite store with fenced leases, hooks, cancel/timeout, preference routing with fallback,
> rate-limit pauses that survive restarts, spend budgets, lane caps, webhook/command
> notifications, restart re-attach, Ed25519-signed client calls with per-client permissions and
> an audit log, a `blocked` outcome for permission denials, and the `cue` client over libeam.
> The Cursor adapter and multiple hosts (M5) come later; see [Milestones](#milestones).

cue is deliberately generic: it knows nothing about any company's repos, ticket system or
release flow. Anything org-specific plugs in through [hooks](#extension-model-hooks-and-plugins).

## Packages

| Package | What it holds |
|---|---|
| `@cue/core` | Job spec + id types, statuses and phases, the `cue.yaml` schema (zod) |
| `@cue/store` | `Store` port (jobs, fenced leases, write-ahead phases, events) and its SQLite implementation |
| `@cue/harness` | `HarnessAdapter` interface, normalised `HarnessEvent`s, the Claude Code and Codex CLI adapters |
| `@cue/router` | Pure routing (`route(spec, config)`), quota/rate-limit state and spend budgets |
| `@cue/daemon` | `cued`: Gateway, Scheduler and JobActors, process controller, script hook runner, notifier; `@cue/daemon/protocol` for clients |
| `@ctx-engineering/cue` (`packages/cli`) | `cue`: the client, itself a short-lived libeam node |

## Design

```
 cue (client node) ──libeam call──▶ Gateway ──▶ SQLite (source of truth: jobs, leases, phases, events)
                                       │ poke                 ▲
                                       ▼                      │ fenced writes
                                   Scheduler ── leaseNext per pool (preference, concurrency, quota, pause, budget, lanes)
                                       │ spawn + watch
                                       ▼
                                   JobActor   prepare → run → post → finalize   (phase written before side effects)
                                       │
                          ProcessController   systemd-run --user --scope … or a process group;
                                              stdout → file, tailed through the harness adapter
```

- **Gateway** (registered as `cue.gateway`) authenticates each call (see [Clients](#clients)),
  validates a submitted spec, applies the client's lane and limits, caps `maxMinutes`, asks the
  router for ordered candidate pools, writes the job and pokes the scheduler. It serves
  `ping / submit / status / list / cancel / logs / events / stats / audit`. `status` on a queued
  job adds `waiting`: why each candidate pool (or the job's lane) can't take it yet.
- **Router** is a pure function over `cue.yaml` rules: the first rule whose `match`
  (labels, requester, lane, verified client) fits yields an ordered list of pools or harnesses;
  a job may pin `harness: claude` or `harness: claude:work`. A client's `pools` allow-list then
  filters the candidates.
- **Scheduler** runs on every tick and every poke. It reclaims expired leases (their old holders
  are fenced out), then works out which pools are *available*: enabled, with a free slot, inside
  their start quota (`rate: {jobs, windowSec}`), not paused by a rate limit and under their spend
  budget (`budget: {usd, windowSec}`, summed from finished jobs' `costUsd`). Each available pool
  takes the best queued job (`leaseNext`: lowest priority, then oldest) that lists it as a
  candidate, **is not preferred elsewhere** (no earlier candidate in the job's list is available)
  and whose lane is not disabled or at its cap. So work stays on a rule's first pool while it has
  room and falls back down the list only when it doesn't. Rate-limit pauses use the reset time a
  harness reports (or a 15-minute default) and are stored, so they survive a restart. At boot it
  adopts the leases this node (`node.id`) still holds and restarts their JobActors. The Gateway's
  `stats` call reports running jobs, pauses, budget spend and lane usage.
- **JobActor** runs one attempt through `prepare` (job dir, `job.json`, preRun hooks), `run`
  (harness), `post` (postRun hooks) and `finalize` (`result.json`, onComplete hooks, finish).
  Each phase is written to the store *before* its side effects and per-attempt state (process
  handle, output offset, parsed outcome) is kept in the store, so a restarted actor resumes
  instead of redoing work. Hooks run off the actor's mailbox, so it keeps renewing its lease and
  noticing cancel requests while they run. Cancel and timeout send SIGTERM to the process group,
  then SIGKILL after a grace period. A rate-limited run goes back to the queue without using an
  attempt (and may then run on a fallback pool); after `maxAttempts` a job fails. Once a job is
  finished, matching `notify` entries fire.
- **Notifications** (`notify` in `cue.yaml`) fire on `terminal`, a specific status, or `flagged`
  results. A webhook gets `POST {event: "job.finished", result}` with optional headers, a timeout
  and one retry on 5xx/429/network errors; a command runs like a hook with `CUE_HOOK=notify` and
  `CUE_RESULT_JSON`. Delivery is best effort and at most once, after the job is recorded, so a
  failing notifier only adds a `notify-failed` event and never changes the job's outcome.
- **ProcessController** starts the harness through `systemd-run --user --scope` (cgroup
  memory/CPU/task limits, whole-tree kill via `systemctl --user stop`) or a plain process group.
  stdout and stderr go to files, never pipes, and the exit code is written atomically, so
  stopping `cued` doesn't stop running harnesses and a restarted `cued` re-attaches to them.
- **Store** is SQLite (`node:sqlite`, WAL, versioned schema). Leases carry a monotonically
  increasing `fence`; every write by a lease holder presents it, and stale holders get
  `StaleLeaseError`. The `Store` interface has contract tests any other backend must pass.
- **Results are honest**: permission denials inside the harness are counted and, depending on
  `safety.onDenial` (or a pool's `onDenial`), either flag the result `permission-denied`
  (`flag`, the default) or end the job as **`blocked`** with the denied tools in its error
  (`block`). A harness that exits without a result line fails, and unparseable output is flagged
  rather than ignored.

### Harness adapters

An adapter is pure: `build(input) → { argv, env }` and `parseLine(line) → HarnessEvent[]`,
plus an optional `validateOptions(pool.options)` that `cued` runs at boot. The daemon owns
processes, isolation, timeouts and kills, so every harness gets the same guarantees. Events are
normalised (`session`, `message`, `tool`, `denial`, `flag`, `rate_limit`, `result`, `unparsed`) so
routing, quota and notifications don't depend on one vendor's format. A `result` without text
means "the last message is the report".

| Adapter | Command | Pool `options` | Notes |
|---|---|---|---|
| `claude` | `claude -p … --output-format stream-json --verbose` | `permissionMode` (`--permission-mode`, passed through: `acceptEdits`, `auto`, `dontAsk`, `plan`, `bypassPermissions`, …), `allowedTools`, `disallowedTools` (lists of tools or rules such as `Bash(git *)`), `chrome` (`true`: `--chrome`, Claude in Chrome; `false`: `--no-chrome`) | without these, headless Claude Code denies tools that would ask for permission; cost, turns, permission denials and rate-limit resets reported |
| `codex` | `codex exec --json --skip-git-repo-check -C <workdir> --sandbox … -- <prompt>` | `sandbox` (`workspace-write` default, `read-only`, `danger-full-access`), `bypassSandbox`, `config` (`-c` overrides) | no cost reported, so budgets count Codex jobs as $0; a failed command whose output shows a sandbox refusal is a denial, while refusals Codex only describes in prose (what 0.171 does) add the `possible-sandbox-refusal` flag; usage limits parsed from "try again in …" |

Fixtures under `packages/harness/test/fixtures/<adapter>/` are recorded from real runs and
sanitised; their READMEs list which ones are hand-written.

### Clients

`cue` is a libeam node. It joins the cluster through `CUE_SEEDS` with the shared `CUE_COOKIE`,
looks up `cue.gateway` and calls it. The cookie only gates cluster membership, so cue adds
**per-client identity** on top:

- `cue keygen --out dev.pem` writes an Ed25519 private key (mode 0600) and prints the public key
  for `clients.<name>.publicKey` in `cue.yaml`.
- The client signs every call (`CUE_CLIENT` + `CUE_KEY_FILE`) over its name, a timestamp, a
  random nonce, the method and a SHA-256 of the canonical JSON arguments.
- Once any `clients` are configured, the Gateway rejects unsigned calls, unknown clients, bad
  signatures, timestamps outside `auth.clockSkewSec` (60 s), replayed nonces (kept in the store,
  so a restart doesn't reopen the window) and verbs the client wasn't granted. With no clients
  it stays open, and `cued` warns about it at boot.
- Per client: `verbs`, `scope` (`own` sees and cancels only its own jobs, others look missing;
  `all` sees everything), `lanes` and `defaultLane`, a `pools` allow-list, `maxActive`
  unfinished jobs and a `maxMinutes` cap. Jobs record their verified `client`; `requester` stays
  a free-form label.
- The **audit log** (store table, `cue audit`) records every submit and cancel and every
  rejected call, with the client, method, job and reason. `ping` is never signed or audited.

### Agent messaging

Long-lived agent sessions can message each other through cue: `cue send <alias> "<text>"`
reaches another Claude Code or Codex session, waking it when idle. Each host with sessions runs
`cued`, which serves a local agent socket. A `SessionStart` hook (`cue claude-hook` or `cue
codex-hook`) registers the session under a stable agent with readable aliases (its folder, or
the name the user gave the session), and messages are kept until the session has queued them:
through Claude Code's inbox socket, or `codex queue` for Codex. `cue setup` installs the hooks,
permission rules and cue's skills (`cue-messaging`, `cue-jobs`, `cue-setup`) into Claude Code and
Codex. See [docs/agent-messaging.md](docs/agent-messaging.md).

## Extension model: hooks and plugins

cue's core never knows about your repositories, tickets or review flow. Organisations add that
through **hooks** declared in `cue.yaml` at three points: `preRun`, `postRun` and `onComplete`.
A hook is a plain executable run without a shell. It gets the job id, job directory, job spec
path, working directory and (after the run) the result path as `CUE_*` environment variables.
A `preRun` hook may print one JSON object to return a different `workdir` (e.g. a fresh git
worktree), extra `env`, `promptAppend` text, or a `resumeSession`. A failing required
`preRun` fails the job before any harness starts. A `postRun` hook is where you'd push a branch or open
a pull request, so the agent itself never needs those credentials. Jobs carry an opaque `meta`
object that cue stores and passes along but never reads, so hooks can carry their own data
(ticket keys, repo lists). In-process TypeScript plugins with the same three points are a
later option; scripts come first because they work with any language and any org.

## Configuration

See [`cue.example.yaml`](cue.example.yaml); the schema and its types live in
`packages/core/src/config.ts`. `cued` refuses to start with a pool whose harness has no adapter
(`claude` and `codex` ship today) or whose `options` the adapter rejects. Jobs in a lane that is
not configured have no lane cap.

## Running

From npm, both binaries come in one package:

```sh
npm install -g @ctx-engineering/cue               # Node >= 22.13; provides cue and cued
cued --check cue.yaml                             # validate a config (pools, cluster, routing); starts nothing
cued cue.yaml
```

From a checkout, the same steps with the built files:

```sh
npm install && npm run build
export CUE_COOKIE="$(openssl rand -hex 24)"      # shared by cued and every client
node packages/daemon/dist/cued.js cue.yaml        # prints the CUE_SEEDS value to use

export CUE_SEEDS=127.0.0.1:47102                  # daemon node.port + 2 (gossip)
echo '{"prompt": "Fix the flaky test in src/foo.test.ts", "workdir": "/srv/repo"}' \
  | node packages/cli/dist/cue.js submit           # prints the job id
node packages/cli/dist/cue.js status <id>
node packages/cli/dist/cue.js logs <id> -n 50
node packages/cli/dist/cue.js cancel <id>
node packages/cli/dist/cue.js stats               # running jobs, pauses, spend, lanes

# with clients in cue.yaml, every call is signed:
node packages/cli/dist/cue.js keygen --out ~/.config/cue/dev.pem   # add the printed key to cue.yaml
export CUE_CLIENT=dev CUE_KEY_FILE=~/.config/cue/dev.pem
node packages/cli/dist/cue.js audit -n 20         # needs the audit verb
```

Each job gets `<dataDir>/jobs/<id>/` with `job.json`, the harness `stdout`/`stderr`, `exit-code`
and `result.json`. Without a `workdir` (from the spec or a preRun hook) the harness runs in that
job directory. Stopping `cued` (SIGTERM) leaves running harnesses alone; start it again with the
same `node.id` and `dataDir` and it picks them up.

## Development

Setting up a new machine:

```sh
# Node >= 22.13 (cue uses node:sqlite); CI tests on 22 and 24
git clone git@github.com:ctx-engineering/cue.git && cd cue
npm ci
npm run check          # lint + build + tests; no agent CLIs or network services needed
```

The tests replay recorded harness fixtures, so `claude` and `codex` are only needed to run real jobs
through `cued` by hand.

CI: [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `npm ci`, lint, build and tests on
Node 22 and 24 for pushes to `main` and for pull requests, then `npm run bundle` and `npm run smoke`.

Releases: only `packages/cli` is published, as `@ctx-engineering/cue`. `npm run bundle`
([`packages/cli/scripts/bundle.mjs`](packages/cli/scripts/bundle.mjs)) uses esbuild to inline the
private `@cue/*` packages into `bundle/cue.js` and `bundle/cued.js`; `libeam`, `zod` and `yaml` stay
real dependencies. The committed `packages/cli/bin/*.js` launchers import the bundle, so npm
always finds the `cue` and `cued` bins even before `prepack` has built it. `npm run smoke` ([`scripts/smoke-pack.sh`](scripts/smoke-pack.sh)) installs the
packed tarball into a scratch prefix and runs a job through the installed `cued` and `cue`.

Releases are automated with [semantic-release](https://semantic-release.gitbook.io/), using the same
policy as djournal ([`scripts/release/policy.mjs`](scripts/release/policy.mjs)):

- PRs are squash-merged and the PR title becomes the commit, so titles must be conventional:
  `<type>(<scope>): <subject>`, with type one of build, ci, chore, docs, feat, fix, perf, refactor,
  revert, style or test. CI checks the title.
- Every push to `main` releases: `feat` bumps the minor version, any other type bumps the patch.
  A breaking change (`feat!:`, or `BREAKING CHANGE:` in the body) bumps the minor while cue is
  0.x and the major from 1.0.
- [`release.yml`](.github/workflows/release.yml) runs check, bundle and smoke, then
  `npm run release`. It sets the version in `packages/cli/package.json` (in git it stays at the
  first release; `v*` tags are the source of truth), publishes with npm trusted publishing (OIDC,
  provenance included), and creates the tag and GitHub Release.
- Publishing only happens when the repository variable `RELEASE_ENABLED` is `true`. Running the
  workflow by hand is a dry run that reports the next version.

One-time setup (repository merge settings: squash merging only, with the PR title as the commit
title, so every commit on `main` follows the policy):

1. After the release setup is merged into `main`, publish 0.1.0 by hand from `main`, because npm
   only accepts a trusted publisher for an existing package:

   ```sh
   git switch main && git pull
   npm login                                       # an owner of the ctx-engineering npm org
   npm ci && npm run smoke                         # prepack rebuilds and re-bundles
   npm publish -w @ctx-engineering/cue             # 0.1.0; no provenance for this one
   ```

2. Tag that same `main` commit, so semantic-release continues from 0.1.0. A tag on a branch commit
   is not reachable from `main` after a squash merge; without a reachable tag the first automated
   release would be 1.0.0.

   ```sh
   git tag v0.1.0 && git push origin v0.1.0
   ```

3. When the next change is ready to release, add the trusted publisher. Then, within 2 days (an
   unused trusted publisher expires): run the release workflow by hand (a dry run that also checks
   npm auth), set `RELEASE_ENABLED=true` (Settings > Secrets and variables > Actions > Variables),
   and merge.

   ```sh
   npm install -g npm@latest                       # npm trust needs npm >= 11.15
   npm trust github @ctx-engineering/cue --repo ctx-engineering/cue --file release.yml --env npm --allow-publish
   ```

   The same settings can be entered on the package's settings page on npmjs.com (organization
   `ctx-engineering`, repository `cue`, workflow `release.yml`, environment `npm`, allow `npm publish`). Once
   releases work, consider setting the package to disallow token publishing.

Repository settings (GitHub, applied 2026-12-08):

- Merging: squash only, with the PR title as the commit title and the PR body as its message;
  branches are deleted after merge.
- Ruleset `main`: changes only through PRs; required checks `title`, `check (22)` and
  `check (24)` from GitHub Actions, on an up-to-date branch; linear history; resolved review
  threads; no force pushes or deletion. Repository admins can bypass only through a PR, never by
  pushing directly.
- Ruleset `release tags`: `v*` tags cannot be moved or deleted (semantic-release creates them).
- Environment `npm`: deploys only from `main`; `release.yml` runs in it and the npm trusted
  publisher requires it.
- Actions: only GitHub-owned actions; the default `GITHUB_TOKEN` is read-only and workflows
  cannot approve PRs.
- Security: Dependabot alerts and security updates, secret scanning with push protection, and
  private vulnerability reporting. [`.github/dependabot.yml`](.github/dependabot.yml) limits
  Dependabot to security PRs whose titles pass the release policy (`build(deps): ...`).

## Milestones

- **M0 – scaffold** (done): packages, types, schema, design, CI.
- **M1 – single node** (done): SQLite store, Gateway, Scheduler, JobActor, process controller,
  hook runner, Claude adapter parsing (fixture-backed), `cue` client; end-to-end tests with a fake
  harness and with the real `cued`/`cue` binaries.
- **M2 – migration shim** (dropped): users switch over to cue clean; no importer or
  predecessor compatibility hooks.
- **M3 – routing and more harnesses** (done): Codex adapter (fixture-backed), preference routing
  with fallback, persisted rate-limit pauses, spend budgets, lane caps, webhook/command
  notifications. The Cursor adapter is deferred.
- **M4 – identity and safety** (done): Ed25519-signed calls with nonce and clock checks,
  per-client verbs, scope, lanes and limits, routing on verified clients, an audit log, a
  `flag | block` denial policy with the `blocked` status, Codex refusal detection, plus
  `cue stats` and wait reasons for queued jobs.
- **M5 – multiple hosts**: runner nodes with libeam roles; store-backed leases across nodes.

## libeam notes

cue uses libeam as a primitives-only dependency. Things to know (as of libeam 0.3.0):

- `ZeroMQTransport` derives a peer's pub port as `rpcPort + 1`, so cue always uses the single
  `port` convention (rpc = p, pub = p+1, gossip = p+2) rather than custom `ports`.
- GenStage `Producer` emits only from `handleDemand`, so a database-backed queue can't push
  newly submitted jobs into pending demand. cue's Scheduler therefore polls the store on ticks and
  pokes and enforces pool concurrency itself.
- `system.getActorByName()` returns an untyped `ActorRef` even with `ActorRegistry` augmentation;
  `ref.call("submit", spec)` would treat `spec` as the timeout. Use `gatewayClient(ref)` from
  `@cue/daemon/protocol`, which always sends `{ method, args }`.
- Actor handlers run one at a time and are awaited, so slow work (hooks) runs off the mailbox and
  reports back with a cast.

## License

ISC
