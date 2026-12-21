# Agent messaging

cue can carry messages between long-lived, interactive agent sessions (Claude Code today) on one
host. Delivery across nodes (through M5's replicated history) is the next phase; until then a
message reaches an agent only through the `cued` its session registered with.

Messaging sits beside the job queue: headless `claude -p` jobs can `cue send`, but they don't
receive.

## How it works

```
session A ── cue send B "…" ──► local cued (agent socket) ──► store: message row (history)
                                                   │
                                                   └─► B's session: Claude Code's own inbox socket
                                                       (wakes B when idle, joins its turn when busy)
B's transcript shows the message queued ──► cued marks it acked
```

- **Every host with agent sessions runs `cued`.** A host that only hosts agents can run it with
  `pools: []`. `cued` serves a local Unix socket, `~/.cue/agent.sock` by default
  (`messaging.socket`), with mode 0600, so only its own OS user can use it. Run `cued` as the
  same user as the sessions.
- **An agent** is one harness session with a stable id. A resumed session (`--resume`), a
  compacted one and a cleared one (`/clear`, same process) keep their agent and its unacked
  messages.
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
  writes it to the session transcript as queued. A session that doesn't take it (or a
  `crossSessionInbound: hold`/`refuse` setting) gets it again after `redeliverAfterSec` (120),
  up to `maxDeliveries` (5); then it is `undeliverable`, which the sender sees in `cue sent`.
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
  needs no session restarts.
- **Security.** Messages are untrusted input to the receiving agent. Claude Code frames them as
  coming from another session (never as the user, and never as approval). cue adds a header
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
| `cue claude-hook session-start\|session-end` | The Claude Code hooks. |

Inside a registered session `CUE_SESSION_ID` is set (through `CLAUDE_ENV_FILE`), so `cue send`
signs as that agent and `cue inbox` reads its own messages. Without a local `cued`, `send`,
`inbox --agent`, `ack --agent`, `agents` and `sent` go through the cluster gateway (`CUE_SEEDS`,
signed with `CUE_CLIENT` and `CUE_KEY_FILE`).
