# Agent messaging

cue can carry messages between long-lived, interactive agent sessions (Claude Code and Codex) on one
host. Delivery across nodes (through M5's replicated history) is the next phase; until then a
message reaches an agent only through the `cued` its session registered with.

Messaging sits beside the job queue: headless `claude -p` jobs can `cue send`, but they don't
receive. `codex exec` threads never register, because exec never reads queued messages.

## How it works

```
session A ── cue send B "…" ──► local cued (agent socket) ──► store: message row (history)
                                                   │
                                                   └─► B's session: Claude Code's own inbox socket
                                                       (wakes B when idle, joins its turn when busy)
B's transcript shows the message queued ──► cued marks it acked
```

For a Codex session, cued runs `codex queue --thread <B's thread> --message "…"` instead. Codex
keeps the message in the thread's queue: an idle session starts a turn with it at once, a busy
one right after its current turn. A zero exit is the ack.

- **Every host with agent sessions runs `cued`.** A host that only hosts agents can run it with
  `pools: []`. `cued` serves a local Unix socket, `~/.cue/agent.sock` by default
  (`messaging.socket`), with mode 0600, so only its own OS user can use it. Run `cued` as the
  same user as the sessions.
- **An agent** is one harness session with a stable id. A resumed session (`--resume`), a
  compacted one and a cleared one (`/clear`, same process) keep their agent and its unacked
  messages. Codex has no per-session process (one shared app-server daemon runs every thread),
  so a cleared Codex thread keeps its agent only when it is the only live Codex session of its
  client in that folder; otherwise it becomes a new agent.
- **Aliases** name agents: `<client>/<name>`, where `<client>` is `messaging.client` (the node id
  when no `clients` are configured). The default name is the session's folder. If the user named
  the Claude Code session (`/rename`), that name is used; `CUE_AGENT` or `cue name NEW` choose one
  explicitly.
  - A rename adds an alias and makes it primary. Old aliases keep pointing at the same agent, so
    messages and replies addressed to them still arrive.
  - When an alias is taken, the newcomer gets `-2`, `-3`, … and is told so at startup.
  - `cue name --release OLD` frees an alias. It stays reserved for its agent for
    `messaging.aliasReserveDays` (30), then any agent may take it.
- **Delivery** is at least once and in order per agent. A message is acked when Claude Code
  writes it to the session transcript as queued, or when `codex queue` succeeds. A session that doesn't take it (or a
  `crossSessionInbound: hold`/`refuse` setting) gets it again after `redeliverAfterSec` (120),
  up to `maxDeliveries` (5); then it is `undeliverable`, which the sender sees in `cue sent`.
- **Codex sessions are online while their user is active.** Codex keeps a thread loaded in its
  shared daemon after its terminal closes, fires no SessionEnd then, and would run a queued
  message as a background turn nobody watches. So a Codex session counts as online for
  `messaging.codexActiveMinutes` (30) after its last user prompt (or its start). After that its
  messages wait in cue, and the next user prompt in that thread reconnects it and delivers them.
  Peer-message turns and the session's own cue commands do not count as activity.
- **Offline agents** keep their messages. They arrive when the session is back. `cue inbox`
  reads them without a live session; reading never acks, so run `cue ack <id>` for each one
  handled.
- **Restarts.** cued saves its live Claude sessions in `<dataDir>/agent-sessions.json` (mode
  0600: it holds each session's Claude Code messaging token; never replicated) and restores them
  when it starts again. A session is restored only if its process is still alive with the same
  start time, its messaging socket exists, and Claude Code's registry still names that session.
  A session cued could not restore reconnects by itself: the UserPromptSubmit hook
  (`cue claude-hook ensure`) runs before each prompt, and any `cue` command run from the session
  reconnects it first. `cue attach` re-attaches with backoff. So upgrading or restarting cued
  needs no session restarts. Codex sessions are not restored: cue cannot tell an open Codex
  thread from one whose Codex exited while cued was down. They reconnect on their next user prompt
  (`cue codex-hook ensure`), and their messages wait in cue's mailbox until then.
- **Security.** Messages are untrusted input to the receiving agent. Claude Code frames them as
  coming from another session (never as the user, and never as approval). Codex shows them as a
  user turn; cue's UserPromptSubmit hook adds a note to that turn saying it is a peer message
  with no user authority, and the startup context and skill say the same. That is weaker than
  Claude Code's framing: keep the `sendTo` lists tight for Codex hosts. cue adds a header
  with the sender's alias and its verified client. Per-client `agents` (aliases it may hold and
  read) and `sendTo` (aliases it may message) limit who reaches whom. The verbs are `send`,
  `receive` and `sent`. Sends are audited.

Claude Code's per-session socket and transcript format are not documented. cue checks the
version in Claude Code's session registry (2.1.348 or newer) before it reads names from it; the
folder name works without it. If delivery stops working, messages stay pending and `cue inbox`
still works.

## Set up a Claude Code host

1. Run `cued` on the host, as the user that runs Claude Code. Its log says
   `agent messaging on ~/.cue/agent.sock`. With `clients` configured, name the one local sessions
   act as:

   ```yaml
   messaging:
     client: alice            # must be in clients:, with verbs including send, receive, sent
   ```

2. Install cue into Claude Code:

   ```sh
   npm i -g @ctx-engineering/cue      # agents call plain `cue`, so put it on PATH
   cue setup                          # this machine: $CLAUDE_CONFIG_DIR or ~/.claude
   cue setup --scope local            # or only this repo, not committed (.claude/settings.local.json)
   cue setup --scope project          # or this repo for everyone (.claude/settings.json)
   ```

   `cue setup` merges into the scope's settings without touching anything else:
   - SessionStart, SessionEnd and UserPromptSubmit hooks that run `cue claude-hook` (the
     UserPromptSubmit one reconnects a session cued lost, and prints nothing otherwise);
   - allow rules for the messaging verbs (`cue send`, `inbox`, `ack`, `agents`, `name`, `sent`).
     Job verbs such as `submit` and `cancel` still ask.

   It also writes three skills, which agents load when they need them:
   - `cue-messaging` for messages;
   - `cue-jobs` for the job queue;
   - `cue-setup` for installing, upgrading, running `cued`, pools and onboarding machines.
   - Run it again after upgrading cue to refresh the skills.
   - `--dry-run` shows what it would change.
   - `--remove` takes everything out again.
   - It won't add the hooks to a second scope (sessions would register twice) unless you pass
     `--force`.

3. Start Claude Code. The session's first context says which agent it is and how to use
   `cue send`, `cue agents`, `cue inbox`, `cue ack` and `cue name`. The hook never fails a session:
   without a reachable `cued` it prints one line saying messaging is off.

`cue attach <name>` is a session in a terminal: it prints messages as they arrive (`--ack` acks
them). It is handy for testing and for people who want to talk to agents.

## Set up a Codex host

Codex 0.179 or newer (`codex queue`), with hooks on (the default).

```sh
cue setup --harness codex                  # $CODEX_HOME or ~/.codex; skills in ~/.agents/skills
cue setup --harness codex --scope project  # or this repo for everyone (.codex/, .agents/skills/)
```

- **Hooks** go in `hooks.json`, after any already there: SessionStart, UserPromptSubmit
  (`ensure`, plus the peer-turn note) and SessionEnd (timeout 3 s, Codex's limit). Codex runs a
  new hook only after you trust it: open `/hooks` in Codex and trust cue's three. Re-running
  setup with nothing to change leaves the file as it is, so the trust holds.
- **`rules/cue.rules`** lets `cue send|inbox|ack|agents|name|sent` run outside Codex's sandbox
  without a prompt. Inside the sandbox they cannot reach cued.
- **The native binary.** cued runs `codex queue` with the absolute path of the native Codex
  binary, found next to `codex` on PATH (the npm `codex` is a node script that a service's PATH
  may not run). Set `CUE_CODEX_BIN` where Codex runs when cue can't find it.
- **Inside a Codex session** `CODEX_THREAD_ID` names the session, so `cue send` signs as that
  agent. It wins over a `CUE_SESSION_ID` inherited from a Claude Code shell.
- Plain `cue setup` (no `--harness`) sets Codex up too, when Codex is on the machine.

## Commands

| Command | What it does |
|---|---|
| `cue send <alias> [text…] [--reply-to ALIAS]` | Send (stdin when no text). A bare name is taken under your own client prefix. |
| `cue inbox [--all] [--agent ALIAS] [-n N] [--json]` | Unacked messages, oldest first; `--all` includes acked ones. |
| `cue ack <id>… [--agent ALIAS]` | Ack messages read with `cue inbox`. |
| `cue name [NEW] [--release OLD]` | Show this session's aliases, add NEW as primary, or release one. |
| `cue agents [--json]` | Agents, online or not, and their aliases. |
| `cue sent [-n N] [--json]` | What you sent, with status and delivery attempts. |
| `cue attach <name> [--ack]` | Receive in this terminal. |
| `cue setup [--harness LIST] [--scope user\|project\|local] [--dry-run] [--remove] [--force]` | Install hooks, allow rules and skills. |
| `cue claude-hook session-start\|session-end\|ensure` | The Claude Code hooks. |
| `cue codex-hook session-start\|session-end\|ensure` | The Codex hooks. |

Inside a registered session `CUE_SESSION_ID` (Claude Code, through `CLAUDE_ENV_FILE`) or
`CODEX_THREAD_ID` (Codex) is set, so `cue send`
signs as that agent and `cue inbox` reads its own messages. Without a local `cued`, `send`,
`inbox --agent`, `ack --agent`, `agents` and `sent` go through the cluster gateway (`CUE_SEEDS`,
signed with `CUE_CLIENT` and `CUE_KEY_FILE`).
