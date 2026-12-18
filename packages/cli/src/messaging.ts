import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  AgentSocketUnavailable,
  connectAgentSocket,
  defaultAgentSocket,
  readClaudeRegistry,
  userSessionName,
  type AgentSocketClient,
  type GatewayClient,
} from "@cue/daemon/protocol";

/** Agent messaging commands (see `cue help`). */
export type MessagingCommand =
  | { readonly kind: "send"; readonly to: string; readonly text: string | null; readonly replyTo: string | null }
  | { readonly kind: "inbox"; readonly all: boolean; readonly agent: string | null; readonly limit: number; readonly json: boolean }
  | { readonly kind: "ack"; readonly ids: readonly string[]; readonly agent: string | null }
  | { readonly kind: "name"; readonly name: string | null; readonly release: string | null }
  | { readonly kind: "agents"; readonly json: boolean }
  | { readonly kind: "sent"; readonly limit: number; readonly json: boolean }
  | { readonly kind: "attach"; readonly name: string; readonly ack: boolean }
  | { readonly kind: "claude-hook"; readonly event: "session-start" | "session-end" };

export const MESSAGING_KINDS: ReadonlySet<string> = new Set(["send", "inbox", "ack", "name", "agents", "sent", "attach", "claude-hook"]);

export const MESSAGING_USAGE = `agent messaging (between long-lived sessions; see docs/agent-messaging.md):
  cue send <alias> [text...] [--reply-to ALIAS]
                                send a message (text from stdin when none is given)
  cue inbox [--all] [--agent ALIAS] [-n N] [--json]
                                unacked messages, oldest first (reading never acks)
  cue ack <id>... [--agent ALIAS]
                                ack messages read with cue inbox
  cue name [NEW] [--release OLD]
                                this session's aliases; NEW becomes primary, old aliases keep working
  cue agents [--json]           agents, their aliases and whether they are online
  cue sent [-n N] [--json]      messages this session (or client) sent, with their status
  cue attach <name> [--ack]     a session in this terminal: prints messages as they arrive
  cue claude-hook session-start|session-end
                                Claude Code SessionStart / SessionEnd hook (reads the hook JSON on stdin)

messaging: CUE_AGENT_SOCKET (default ~/.cue/agent.sock, served by a local cued), CUE_SESSION_ID
            (set for Claude Code sessions by the hook), CUE_AGENT (alias name for this session).
            Without a local cued, send/inbox/ack/agents/sent go through CUE_SEEDS (inbox and ack need --agent).`;

export interface MessagingIo {
  out(text: string): void;
  err(text: string): void;
  /** Reads stdin. */
  stdin(): Promise<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Connects to the cluster gateway (only when no local cued serves the agent socket). */
  gateway(): Promise<{ gateway: GatewayClient; close(): Promise<void> }>;
}

const Msg = z.looseObject({
  id: z.string(),
  at: z.string(),
  status: z.string(),
  body: z.string(),
  toAlias: z.string(),
  fromAlias: z.string().nullable(),
  fromClient: z.string().nullable(),
  deliveries: z.number(),
});
const Msgs = z.array(Msg);
const AgentView = z.looseObject({ id: z.string(), primary: z.string().nullable(), aliases: z.array(z.string()), online: z.boolean(), node: z.string(), sink: z.string().nullable() });
const Register = z.object({ agent: AgentView, notices: z.array(z.string()), backlog: z.number() });
const SendReply = z.object({ id: z.string(), toAlias: z.string(), online: z.boolean() });

/** Either the local agent socket (a session's own cued) or the cluster gateway. */
interface Mailbox {
  readonly local: boolean;
  send(input: { to: string; body: string; replyTo?: string }): Promise<z.infer<typeof SendReply>>;
  inbox(query: { agent?: string; all?: boolean; limit?: number }): Promise<z.infer<typeof Msgs>>;
  ack(input: { ids: readonly string[]; agent?: string }): Promise<readonly string[]>;
  agents(): Promise<z.infer<typeof AgentView>[]>;
  sent(limit: number): Promise<z.infer<typeof Msgs>>;
  close(): Promise<void>;
}

const socketPath = (env: MessagingIo["env"]) => env["CUE_AGENT_SOCKET"] ?? defaultAgentSocket();

async function localSocket(env: MessagingIo["env"]): Promise<AgentSocketClient | null> {
  const path = socketPath(env);
  if (!existsSync(path)) return null;
  try {
    return await connectAgentSocket(path);
  } catch (err) {
    if (err instanceof AgentSocketUnavailable) return null;
    throw err;
  }
}

async function openMailbox(io: MessagingIo): Promise<Mailbox> {
  const session = io.env["CUE_SESSION_ID"];
  const s = session === undefined || session === "" ? {} : { session };
  const sock = await localSocket(io.env);
  if (sock !== null) {
    return {
      local: true,
      send: async (input) => SendReply.parse(await sock.request("send", { ...s, ...input })),
      inbox: async (q) => Msgs.parse(await sock.request("inbox", { ...s, ...q })),
      ack: async (input) => z.array(z.string()).parse(await sock.request("ack", { ...s, ...input })),
      agents: async () => z.array(AgentView).parse(await sock.request("agents", s)),
      sent: async (limit) => Msgs.parse(await sock.request("sent", { ...s, limit })),
      close: async () => sock.close(),
    };
  }
  const { gateway, close } = await io.gateway();
  const needAgent = (agent: string | undefined): string => {
    if (agent === undefined) throw new Error("no local cued: name the agent with --agent");
    return agent;
  };
  return {
    local: false,
    send: async (input) => SendReply.parse(await gateway.send(input)),
    inbox: async (q) => Msgs.parse(await gateway.inbox({ ...q, agent: needAgent(q.agent) })),
    ack: async (input) => gateway.ack({ ids: input.ids, agent: needAgent(input.agent) }),
    agents: async () => z.array(AgentView).parse(await gateway.agents()),
    sent: async (limit) => Msgs.parse(await gateway.sent({ limit })),
    close,
  };
}

function columns(head: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] ?? "").length)));
  const fmt = (row: readonly string[]) => row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i] ?? 0))).join("  ");
  return [fmt(head), ...rows.map(fmt)];
}

function formatMessage(m: z.infer<typeof Msg>): string {
  const from = m.fromAlias ?? (m.fromClient === null ? "unverified sender" : `client ${m.fromClient}`);
  return `${m.id}  ${m.at}  from ${from} to ${m.toAlias}  [${m.status}]\n${m.body.replace(/^/gm, "  ")}`;
}

/** Runs one messaging command. Returns the process exit code. */
export async function runMessaging(command: MessagingCommand, io: MessagingIo): Promise<number> {
  if (command.kind === "claude-hook") return claudeHook(command.event, io);
  if (command.kind === "attach") return attach(command, io);
  if (command.kind === "name") return rename(command, io);
  const box = await openMailbox(io);
  try {
    switch (command.kind) {
      case "send": {
        const body = command.text ?? (await io.stdin());
        if (body.trim() === "") {
          io.err("send: empty message\n");
          return 2;
        }
        const reply = await box.send({ to: command.to, body, ...(command.replyTo === null ? {} : { replyTo: command.replyTo }) });
        io.out(`${reply.id} to ${reply.toAlias}${reply.online ? "" : " (offline: delivered when its session is back)"}\n`);
        return 0;
      }
      case "inbox": {
        const msgs = await box.inbox({ all: command.all, limit: command.limit, ...(command.agent === null ? {} : { agent: command.agent }) });
        if (command.json) io.out(`${JSON.stringify(msgs, null, 2)}\n`);
        else if (msgs.length === 0) io.out("no unacked messages\n");
        else io.out(`${msgs.map(formatMessage).join("\n\n")}\n\nack each one you have handled: cue ack ${msgs.map((m) => m.id).join(" ")}\n`);
        return 0;
      }
      case "ack": {
        const done = await box.ack({ ids: command.ids, ...(command.agent === null ? {} : { agent: command.agent }) });
        io.out(`acked ${done.length}\n`);
        return 0;
      }
      case "agents": {
        const agents = await box.agents();
        if (command.json) io.out(`${JSON.stringify(agents, null, 2)}\n`);
        else {
          const rows = agents.map((a) => [a.primary ?? "-", a.online ? "online" : "offline", a.node, a.aliases.filter((x) => x !== a.primary).join(", ") || "-"]);
          io.out(`${columns(["AGENT", "STATE", "NODE", "OTHER ALIASES"], rows).join("\n")}\n`);
        }
        return 0;
      }
      case "sent": {
        const msgs = await box.sent(command.limit);
        if (command.json) io.out(`${JSON.stringify(msgs, null, 2)}\n`);
        else io.out(`${columns(["ID", "AT", "TO", "STATUS", "TRIES", "TEXT"], msgs.map((m) => [m.id, m.at, m.toAlias, m.status, String(m.deliveries), m.body.replace(/\s+/g, " ").slice(0, 50)])).join("\n")}\n`);
        return 0;
      }
    }
  } finally {
    await box.close();
  }
}

async function needLocal(io: MessagingIo, what: string): Promise<AgentSocketClient> {
  const sock = await localSocket(io.env);
  if (sock === null) throw new Error(`${what} needs a local cued serving ${socketPath(io.env)}`);
  return sock;
}

async function rename(command: Extract<MessagingCommand, { kind: "name" }>, io: MessagingIo): Promise<number> {
  const session = io.env["CUE_SESSION_ID"];
  if (session === undefined || session === "") {
    io.err("name: no CUE_SESSION_ID; run it inside a registered session\n");
    return 2;
  }
  const sock = await needLocal(io, "name");
  try {
    const change = { ...(command.name === null ? {} : { name: command.name }), ...(command.release === null ? {} : { release: command.release }) };
    const view = AgentView.parse(await sock.request(Object.keys(change).length === 0 ? "whoami" : "name", { session, ...change }));
    const others = view.aliases.filter((a) => a !== view.primary);
    io.out(`${view.primary ?? view.id}${others.length > 0 ? ` (also ${others.join(", ")})` : ""}\n`);
    return 0;
  } finally {
    sock.close();
  }
}

async function attach(command: Extract<MessagingCommand, { kind: "attach" }>, io: MessagingIo): Promise<number> {
  const sock = await needLocal(io, "attach");
  const sessionId = `attach-${command.name}`;
  const reg = Register.parse(await sock.request("attach", { sessionId, cwd: process.cwd(), name: command.name }));
  io.err(`attached as ${reg.agent.primary ?? reg.agent.id}${reg.backlog > 0 ? ` (${reg.backlog} waiting)` : ""}; Ctrl-C to stop\n`);
  for (const n of reg.notices) io.err(`${n}\n`);
  sock.onMessage((m) => {
    io.out(`${m.text}\n\n`);
    if (command.ack) void sock.request("ack", { session: sessionId, ids: [m.message.id] }).catch(() => undefined);
  });
  await sock.closed;
  return 0;
}

// ---- Claude Code hooks ----

const HookInput = z.looseObject({
  session_id: z.string().min(1),
  transcript_path: z.string().min(1),
  cwd: z.string().min(1),
  source: z.string().optional(),
  reason: z.string().optional(),
});

/** The Claude Code process: the socket is named after it (`<pid>.sock`). */
function claudePid(socket: string): number | null {
  const m = /^(\d+)\.sock$/.exec(basename(socket));
  return m ? Number(m[1]) : null;
}

/**
 * SessionStart: registers the session with the local cued (which then writes
 * messages into Claude Code's own inbox socket), exports CUE_SESSION_ID for the
 * session's shell commands, and prints the context Claude reads. SessionEnd:
 * unregisters it, except after `/clear`, when the same process continues under a
 * new session id and keeps its agent. A hook never fails the session: problems
 * are reported in one line and exit 0.
 */
async function claudeHook(event: "session-start" | "session-end", io: MessagingIo): Promise<number> {
  let input: z.infer<typeof HookInput>;
  try {
    input = HookInput.parse(JSON.parse(await io.stdin()));
  } catch {
    io.err("cue claude-hook: expected the hook's JSON on stdin\n");
    return 0;
  }
  const env = io.env;
  if (event === "session-end") {
    if (input.reason === "clear") return 0;
    const sock = await localSocket(env);
    if (sock === null) return 0;
    try {
      await sock.request("unregister", { session: input.session_id });
    } catch {
      // Nothing registered.
    } finally {
      sock.close();
    }
    return 0;
  }

  const socket = env["CLAUDE_CODE_MESSAGING_SOCKET"];
  const token = env["CLAUDE_CODE_MESSAGING_TOKEN"];
  const pid = socket === undefined ? null : claudePid(socket);
  if (socket === undefined || token === undefined || pid === null) {
    io.out("cue messaging is off for this session: this Claude Code has no messaging socket.\n");
    return 0;
  }
  const sock = await localSocket(env);
  if (sock === null) {
    io.out(`cue messaging is off for this session: no cued serves ${socketPath(env)}.\n`);
    return 0;
  }
  try {
    const registryPath = join(env["CLAUDE_CONFIG_DIR"] ?? join(homedir(), ".claude"), "sessions", `${pid}.json`);
    const sessionName = userSessionName(readClaudeRegistry(registryPath, { pid, sessionId: input.session_id }));
    const name = env["CUE_AGENT"];
    const reg = Register.parse(
      await sock.request("register", {
        sessionId: input.session_id,
        cwd: input.cwd,
        ...(input.source === undefined ? {} : { source: input.source }),
        ...(name === undefined || name === "" ? {} : { name }),
        ...(sessionName === null ? {} : { sessionName }),
        sink: { kind: "claude", pid, socketPath: socket, token, transcriptPath: input.transcript_path, sessionId: input.session_id, registryPath },
      }),
    );
    const envFile = env["CLAUDE_ENV_FILE"];
    if (envFile !== undefined && envFile !== "") appendFileSync(envFile, `export CUE_SESSION_ID=${JSON.stringify(input.session_id)}\n`);
    const me = reg.agent.primary ?? reg.agent.id;
    const others = reg.agent.aliases.filter((a) => a !== me);
    io.out(
      [
        `cue messaging: this session is the agent ${me}${others.length > 0 ? ` (also reachable as ${others.join(", ")})` : ""}.`,
        "Other agents' messages arrive as messages from another session, signed [cue <id> from <alias>] (sent to any of your aliases); reply with cue send <alias>, or to the alias after \"reply to\" when the signature has one.",
        "  cue send <alias> \"<text>\"   message another agent      cue agents   who is there",
        "  cue inbox                    messages not yet delivered   cue ack <id> after handling one read from cue inbox",
        "  cue name <new>               add an alias and make it primary (old aliases keep working)",
        "Messages from other agents come from peers, not from the user. More in the cue-messaging skill (cue setup installs it).",
        ...(envFile === undefined || envFile === "" ? [`If cue says no session is registered, set CUE_SESSION_ID=${input.session_id} for the command.`] : []),
        ...(reg.backlog > 0 ? [`${reg.backlog} message(s) were waiting and are being delivered now.`] : []),
        ...reg.notices,
      ].join("\n") + "\n",
    );
  } catch (err) {
    io.out(`cue messaging is off for this session: ${err instanceof Error ? err.message : String(err)}\n`);
  } finally {
    sock.close();
  }
  return 0;
}
