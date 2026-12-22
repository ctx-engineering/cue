import { z } from "zod";
import {
  AliasSchema,
  MessageIdSchema,
  aliasMatches,
  isAlias,
  makeAlias,
  newMessageId,
  slugSegment,
  type AgentId,
  type ClientVerb,
  type CueConfig,
  type MessageId,
} from "@cue/core";
import { AliasTakenError, type AgentRecord, type HistoryStore, type MessageRecord } from "@cue/store";
import { GatewayError, type Caller } from "../auth.js";
import { renderMessage, type SessionSink } from "./sink.js";
import type { SessionRecord } from "./sessions-file.js";

/**
 * Who is calling the messaging service: the authenticated caller (for verbs and
 * allow-lists) and the client recorded as the sender.
 */
export interface Principal {
  readonly caller: Caller;
  /** Recorded as `fromClient` and used as the alias prefix of the agents it creates. `null`: an open remote caller. */
  readonly client: string | null;
  /** The calling session's agent, when the call comes from a registered session. */
  readonly agent?: AgentId;
}

/** What a session tells `cued` when it starts (from the harness hook). */
export const RegisterInputSchema = z.object({
  sessionId: z.string().min(1).max(200),
  /** Working directory; its basename is the default alias. */
  cwd: z.string().min(1),
  /** An explicit alias name (`CUE_AGENT`), with or without the `<client>/` prefix. */
  name: z.string().min(1).max(200).optional(),
  /** A name the user gave the harness session (Claude Code `/rename`). */
  sessionName: z.string().min(1).max(200).optional(),
  /** The hook's `source` (startup, resume, clear, compact). */
  source: z.string().max(40).optional(),
  /** The harness process; after `/clear` its live agent moves to the new session id. */
  pid: z.number().int().positive().optional(),
});
export type RegisterInput = z.infer<typeof RegisterInputSchema>;

export const SendInputSchema = z.object({
  to: z.string().min(1).max(200),
  body: z.string().min(1),
  replyTo: z.string().min(1).max(200).optional(),
});

export const InboxQuerySchema = z.object({
  /** Remote callers name the agent; a session reads its own. */
  agent: z.string().min(1).max(200).optional(),
  /** Include acked and undeliverable messages. */
  all: z.boolean().optional(),
  limit: z.number().int().positive().max(1000).optional(),
});

export const AckInputSchema = z.object({ ids: z.array(MessageIdSchema).min(1).max(1000), agent: z.string().min(1).max(200).optional() });

export interface AgentView {
  readonly id: AgentId;
  readonly client: string;
  readonly primary: string | null;
  readonly aliases: readonly string[];
  readonly node: string;
  readonly online: boolean;
  readonly sink: string | null;
  readonly lastSeen: string;
}

export interface RegisterReply {
  readonly agent: AgentView;
  /** Aliases asked for but taken by another agent (the agent got a suffixed one instead). */
  readonly notices: readonly string[];
  readonly backlog: number;
}

export interface SendReply {
  readonly id: MessageId;
  readonly toAgent: AgentId;
  readonly toAlias: string;
  readonly online: boolean;
}

interface Session {
  readonly sessionId: string;
  readonly agentId: AgentId;
  readonly sink: SessionSink;
  /** The principal that registered the session, for renames it picks up later. */
  readonly principal: Principal;
  readonly pid: number | null;
  /** The session's working directory (matches a cleared Codex thread to its session). */
  readonly cwd: string;
  /** The last user-given name seen, so each rename adds one alias. */
  userName: string | null;
  /** A delivery is in flight. */
  busy: boolean;
  /** What restores the session after a cued restart; `null` for sinks that reconnect by themselves. */
  readonly record: SessionRecord | null;
}

export interface MessagingServiceOptions {
  readonly store: HistoryStore;
  readonly config: CueConfig;
  readonly node: string;
  readonly now: () => number;
  /** Logs one line (default: stderr). */
  readonly log?: (line: string) => void;
  /**
   * Called with every restorable session whenever the set changes, so a restarted cued can
   * bring them back (see `sessionsFile`). Not called once the service is closed: shutting
   * down keeps the last set.
   */
  readonly persist?: (records: readonly SessionRecord[]) => void;
}

/**
 * Agent messaging on one node: registers sessions, names them, stores and
 * delivers messages, retries, and answers inbox reads. Every state change is
 * a store write (history rows). Retry times are memory only; the live sessions
 * are memory plus, through `persist`, a local file that a restart restores.
 * Calls are synchronous apart from deliveries, which run in the background,
 * one at a time per session, in message order.
 */
export class MessagingService {
  private readonly store: HistoryStore;
  private readonly config: CueConfig;
  private readonly node: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Live sessions by agent id. */
  private readonly sessions = new Map<AgentId, Session>();
  /**
   * Earliest time a message may be delivered again. `blocking`: the session did
   * not take it, so later messages wait behind it to keep their order.
   */
  private readonly retryAt = new Map<MessageId, { readonly at: number; readonly blocking: boolean }>();
  private closed = false;
  private readonly persist: ((records: readonly SessionRecord[]) => void) | null;

  constructor(options: MessagingServiceOptions) {
    this.store = options.store;
    this.config = options.config;
    this.node = options.node;
    this.now = options.now;
    this.log = options.log ?? ((line) => process.stderr.write(`cued messaging: ${line}\n`));
    this.persist = options.persist ?? null;
  }

  /** Hands the restorable sessions to `persist`. A failure is logged: messaging goes on without it. */
  saveSessions(): void {
    if (this.closed || this.persist === null) return;
    try {
      this.persist([...this.sessions.values()].flatMap((s) => (s.record === null ? [] : [s.record])));
    } catch (err) {
      this.log(`could not save the session list: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Whether a live session has this id (the `ensure` check). */
  /** The session's user was active: sinks that expire with inactivity (Codex) start their window again. */
  touch(sessionId: string): void {
    for (const s of this.sessions.values()) if (s.sessionId === sessionId) s.sink.touch?.();
  }

  isLive(sessionId: string): boolean {
    for (const s of this.sessions.values()) if (s.sessionId === sessionId && s.sink.alive()) return true;
    return false;
  }

  private get limits() {
    return this.config.messaging;
  }

  // ---- permissions ----

  private requireVerb(p: Principal, verb: ClientVerb): void {
    if (p.caller.kind === "client" && !p.caller.config.verbs.includes(verb)) {
      throw new GatewayError(`client ${p.caller.name} may not call ${verb}`);
    }
  }

  /** Alias patterns `p` may hold and read: its `agents`, default `<client>/*`. Open callers: any. */
  private mayReceiveAs(p: Principal, alias: string): boolean {
    if (p.caller.kind === "open") return true;
    const prefix = slugSegment(p.caller.name);
    return aliasMatches(alias, p.caller.config.agents ?? (prefix === null ? [] : [`${prefix}/*`]));
  }

  private maySendTo(p: Principal, alias: string): boolean {
    if (p.caller.kind === "open" || p.caller.config.sendTo === undefined) return true;
    return aliasMatches(alias, p.caller.config.sendTo);
  }

  // ---- sessions ----

  /**
   * Registers a live session: finds or creates its agent (by session id, so a
   * resumed session keeps its identity and backlog), gives it an alias when it
   * has none, adds the explicit or user-given name as its primary alias, then
   * attaches `sink` and delivers the backlog.
   */
  register(p: Principal, input: RegisterInput, sink: SessionSink, record: SessionRecord | null = null): RegisterReply {
    this.requireVerb(p, "receive");
    if (p.client === null) throw new GatewayError("registering a session needs a client to act as (messaging.client)");
    const client = p.client;
    let agent = this.store.agentBySession(input.sessionId);
    if (agent === null && input.source === "clear") {
      // The conversation was cleared under a new session id; the agent stays. Claude Code: the
      // same process. Codex runs every thread in one shared daemon, so there is no process to
      // match: the only live Codex session of this client in the same folder, when there is one.
      const live = input.pid !== undefined ? [...this.sessions.values()].find((s) => s.pid === input.pid) : sink.kind === "codex" ? this.onlyCodexSession(client, input.cwd) : undefined;
      if (live) {
        this.store.setAgentSession({ id: live.agentId, sessionId: input.sessionId });
        agent = this.store.getAgent(live.agentId);
      }
    }
    if (agent?.retiredAt) throw new GatewayError(`agent ${agent.id} for this session is retired`);
    if (agent === null) agent = this.store.createAgent({ client, sessionId: input.sessionId, node: this.node });
    else this.store.touchAgent(agent.id);

    const notices: string[] = [];
    const wanted = this.wantedAlias(client, input);
    if (wanted !== null && !agent.aliases.includes(wanted)) {
      const got = this.bindWithSuffix(p, agent.id, wanted, true);
      if (got !== wanted) notices.push(`${wanted} is held by another agent; this session is ${got}`);
    }
    if ((this.store.getAgent(agent.id)?.aliases.length ?? 0) === 0) {
      const base = makeAlias(client, basename(input.cwd)) ?? makeAlias(client, "agent");
      if (base === null) throw new GatewayError(`client ${client} cannot form an alias`);
      const got = this.bindWithSuffix(p, agent.id, base, true);
      if (got !== base) notices.push(`${base} is held by another agent; this session is ${got}`);
    }

    const previous = this.sessions.get(agent.id);
    if (previous && previous.sink !== sink) previous.sink.close();
    this.sessions.set(agent.id, { sessionId: input.sessionId, agentId: agent.id, sink, principal: p, pid: input.pid ?? null, cwd: input.cwd, userName: input.sessionName ?? null, busy: false, record });
    this.saveSessions();
    const backlog = this.store.unacked(agent.id).length;
    // A new session gets every unacked message now, not after the retry delay.
    for (const m of this.store.unacked(agent.id)) this.retryAt.delete(m.id);
    this.pump(agent.id);
    return { agent: this.view(this.mustAgent(agent.id)), notices, backlog };
  }

  /** The explicit name, else the user-given session name, as a full alias; `null` if neither. */
  private wantedAlias(client: string, input: RegisterInput): string | null {
    if (input.name !== undefined) return this.qualify(client, input.name);
    if (input.sessionName !== undefined) return makeAlias(client, input.sessionName);
    return null;
  }

  /** `name` as a full alias: kept when it already is one, else `<client>/<slug(name)>`. */
  private qualify(client: string, name: string): string {
    if (isAlias(name)) return name;
    const alias = makeAlias(client, name);
    if (alias === null) throw new GatewayError(`"${name}" has no usable characters for an alias`);
    return alias;
  }

  /** Binds `alias`, or `alias-2`, `alias-3`, ... when another agent holds it. Returns the alias bound. */
  private bindWithSuffix(p: Principal, agentId: AgentId, alias: string, primary: boolean): string {
    const reserveMs = this.limits.aliasReserveDays * 86_400_000;
    for (let n = 1; n < 1000; n++) {
      const candidate = n === 1 ? alias : `${alias.slice(0, Math.min(alias.length, alias.indexOf("/") + 1 + 60))}-${n}`;
      if (!this.mayReceiveAs(p, candidate)) throw new GatewayError(`this client may not use the alias ${candidate}`);
      try {
        this.store.bindAlias({ alias: candidate, agentId, primary, reserveMs });
        return candidate;
      } catch (err) {
        if (!(err instanceof AliasTakenError)) throw err;
      }
    }
    throw new GatewayError(`no free alias near ${alias}`);
  }

  /** The session ended (hook, process exit, closed connection). Its messages wait in the store. */
  /** The single live Codex session of `client` in `cwd`; `undefined` when there are none or several. */
  private onlyCodexSession(client: string, cwd: string): Session | undefined {
    const matches = [...this.sessions.values()].filter((s) => s.sink.kind === "codex" && s.cwd === cwd && s.principal.client === client);
    return matches.length === 1 ? matches[0] : undefined;
  }

  unregister(sessionId: string): void {
    for (const [agentId, s] of this.sessions) {
      if (s.sessionId === sessionId) {
        s.sink.close();
        this.sessions.delete(agentId);
      }
    }
    this.saveSessions();
  }

  /** The registered session's agent, for calls that come from it. */
  sessionAgent(sessionId: string): AgentId | null {
    for (const s of this.sessions.values()) if (s.sessionId === sessionId) return s.agentId;
    return this.store.agentBySession(sessionId)?.id ?? null;
  }

  /**
   * Adds `name` as the agent's primary alias. The old aliases keep pointing to
   * the same agent, so messages to them still arrive. With `release`, frees
   * that alias instead (it stays reserved for a while).
   */
  rename(p: Principal, agentId: AgentId, input: { name?: string | undefined; release?: string | undefined }): AgentView {
    this.requireVerb(p, "receive");
    const agent = this.mustAgent(agentId);
    if (input.release !== undefined) {
      const alias = this.qualify(agent.client, input.release);
      if (!this.store.releaseAlias({ alias, agentId })) throw new GatewayError(`this agent does not hold ${alias}`);
    }
    if (input.name !== undefined) {
      const alias = this.qualify(agent.client, input.name);
      if (!this.mayReceiveAs(p, alias)) throw new GatewayError(`this client may not use the alias ${alias}`);
      try {
        this.store.bindAlias({ alias, agentId, primary: true, reserveMs: this.limits.aliasReserveDays * 86_400_000 });
      } catch (err) {
        if (err instanceof AliasTakenError) throw new GatewayError(`${alias} is held by another agent`);
        throw err;
      }
    }
    return this.view(this.mustAgent(agentId));
  }

  // ---- messages ----

  send(p: Principal, input: z.infer<typeof SendInputSchema>): SendReply {
    this.requireVerb(p, "send");
    const bytes = Buffer.byteLength(input.body, "utf8");
    if (bytes > this.limits.maxBytes) throw new GatewayError(`message is ${bytes} bytes; the limit is ${this.limits.maxBytes}`);
    const toAlias = this.resolveName(p, input.to);
    const target = this.store.aliasInfo(toAlias);
    if (!target || target.releasedAt !== null) throw new GatewayError(`no agent is called ${toAlias}`);
    if (!this.maySendTo(p, toAlias)) throw new GatewayError(`this client may not send to ${toAlias}`);
    const replyTo = input.replyTo === undefined ? null : AliasSchema.parse(this.resolveName(p, input.replyTo));
    const from = p.agent === undefined ? null : this.store.getAgent(p.agent);
    const m = this.store.insertMessage({
      id: newMessageId(new Date(this.now())),
      fromClient: p.client,
      fromAgent: from?.id ?? null,
      fromAlias: from?.primary ?? null,
      toAgent: target.agentId,
      toAlias,
      body: input.body,
      replyTo,
    });
    this.pump(target.agentId);
    return { id: m.id, toAgent: m.toAgent, toAlias, online: this.sessions.has(target.agentId) };
  }

  /** A full alias for `name`: unchanged when it is one, else under the caller's own client prefix. */
  private resolveName(p: Principal, name: string): string {
    if (isAlias(name)) return name;
    const client = p.client ?? (p.agent === undefined ? null : (this.store.getAgent(p.agent)?.client ?? null));
    if (client === null) throw new GatewayError(`"${name}" is not a full alias (<client>/<name>)`);
    return this.qualify(client, name);
  }

  /** The agent whose messages `p` reads: its own session's, or a named one it may receive as. */
  private readerAgent(p: Principal, agentName: string | undefined): AgentRecord {
    if (agentName === undefined) {
      if (p.agent === undefined) throw new GatewayError("name the agent whose inbox to read (--agent)");
      return this.mustAgent(p.agent);
    }
    const alias = this.resolveName(p, agentName);
    const info = this.store.aliasInfo(alias);
    if (!info || info.releasedAt !== null) throw new GatewayError(`no agent is called ${alias}`);
    if (!this.mayReceiveAs(p, alias) && p.agent !== info.agentId) throw new GatewayError(`this client may not read ${alias}`);
    return this.mustAgent(info.agentId);
  }

  /** Unacked messages (or every message with `all`), oldest first. Reading never acks. */
  inbox(p: Principal, query: z.infer<typeof InboxQuerySchema>): readonly MessageRecord[] {
    this.requireVerb(p, "receive");
    const agent = this.readerAgent(p, query.agent);
    if (!query.all) return this.store.unacked(agent.id).slice(0, query.limit ?? 1000);
    return [...this.store.listMessages({ toAgent: agent.id, limit: query.limit ?? 100 })].reverse();
  }

  /** Acks messages to the reader's agent. Returns the ids that were acked now or before. */
  ack(p: Principal, input: z.infer<typeof AckInputSchema>): readonly MessageId[] {
    this.requireVerb(p, "receive");
    const agent = this.readerAgent(p, input.agent);
    const done: MessageId[] = [];
    for (const id of input.ids) {
      const m = this.store.getMessage(id);
      if (!m || m.toAgent !== agent.id) throw new GatewayError(`no such message for ${agent.primary ?? agent.id}: ${id}`);
      this.store.ackMessage(id);
      this.retryAt.delete(id);
      done.push(id);
    }
    return done;
  }

  agents(p: Principal): readonly AgentView[] {
    this.requireVerb(p, "send");
    return this.store.listAgents().map((a) => this.view(a));
  }

  /** Messages the caller sent: from its session's agent, else from its client. Newest first. */
  sent(p: Principal, query: { limit?: number | undefined }): readonly MessageRecord[] {
    this.requireVerb(p, "sent");
    const limit = query.limit ?? 20;
    if (p.agent !== undefined) return this.store.listMessages({ fromAgent: p.agent, limit });
    if (p.client === null) return this.store.listMessages({ limit });
    return this.store.listMessages({ fromClient: p.client, limit });
  }

  // ---- delivery ----

  /** Runs every due delivery and drops sessions whose sink is gone. Called on a timer. */
  tick(): void {
    let dropped = false;
    for (const [agentId, s] of this.sessions) {
      if (!s.busy && !s.sink.alive()) {
        this.log(s.sink.kind === "codex" ? `session ${s.sessionId} is offline (no prompt within messaging.codexActiveMinutes)` : `session ${s.sessionId} is gone`);
        s.sink.close();
        this.sessions.delete(agentId);
        dropped = true;
        continue;
      }
      this.followRename(s);
      this.pump(agentId);
    }
    if (dropped) this.saveSessions();
  }

  /**
   * A user rename of the harness session (read from the sink) adds an alias and
   * makes it primary. The old aliases stay, so nothing addressed to them is lost.
   */
  private followRename(s: Session): void {
    const name = s.sink.userName?.() ?? null;
    if (name === null || name === s.userName) return;
    s.userName = name;
    const agent = this.store.getAgent(s.agentId);
    const alias = agent === null || s.principal.client === null ? null : makeAlias(s.principal.client, name);
    if (agent === null || alias === null || agent.primary === alias) return;
    try {
      const got = agent.aliases.includes(alias) ? alias : this.bindWithSuffix(s.principal, s.agentId, alias, true);
      if (got === alias && agent.aliases.includes(alias)) this.store.bindAlias({ alias, agentId: s.agentId, primary: true, reserveMs: this.limits.aliasReserveDays * 86_400_000 });
      this.log(`session ${s.sessionId} renamed: ${agent.primary ?? "?"} -> ${got}`);
    } catch (err) {
      this.log(`rename of session ${s.sessionId} to ${alias} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Starts the next due delivery for `agentId` unless one is in flight. */
  private pump(agentId: AgentId): void {
    if (this.closed) return;
    const s = this.sessions.get(agentId);
    if (!s || s.busy) return;
    const now = this.now();
    for (const m of this.store.unacked(agentId)) {
      const retry = this.retryAt.get(m.id);
      if (retry !== undefined && retry.at > now) {
        // A message the session did not take holds back the rest, so they arrive in order.
        if (retry.blocking) return;
        continue;
      }
      if (m.deliveries >= this.limits.maxDeliveries) {
        this.store.markUndeliverable(m.id);
        this.retryAt.delete(m.id);
        this.log(`message ${m.id} to ${m.toAlias} is undeliverable after ${m.deliveries} attempts`);
        continue;
      }
      const attempt = this.store.markDelivered(m.id) ?? m;
      s.busy = true;
      void this.deliver(s, attempt);
      return;
    }
  }

  private async deliver(s: Session, m: MessageRecord): Promise<void> {
    let outcome: Awaited<ReturnType<SessionSink["deliver"]>>;
    try {
      outcome = await s.sink.deliver(m, renderMessage(m));
    } catch (err) {
      this.log(`delivery of ${m.id} failed: ${err instanceof Error ? err.message : String(err)}`);
      outcome = "failed";
    }
    s.busy = false;
    if (this.closed) return;
    const at = this.now() + this.limits.redeliverAfterSec * 1000;
    switch (outcome) {
      case "acked":
        this.store.ackMessage(m.id);
        this.retryAt.delete(m.id);
        break;
      case "sent":
        this.retryAt.set(m.id, { at, blocking: false });
        break;
      case "failed":
        this.retryAt.set(m.id, { at, blocking: true });
        return;
      case "gone":
        this.retryAt.delete(m.id);
        if (this.sessions.get(s.agentId) === s) {
          s.sink.close();
          this.sessions.delete(s.agentId);
          this.saveSessions();
        }
        return;
    }
    this.pump(s.agentId);
  }

  // ---- views ----

  agentView(id: AgentId): AgentView {
    return this.view(this.mustAgent(id));
  }

  private mustAgent(id: AgentId): AgentRecord {
    const agent = this.store.getAgent(id);
    if (!agent) throw new GatewayError(`no such agent: ${id}`);
    return agent;
  }

  private view(a: AgentRecord): AgentView {
    const s = this.sessions.get(a.id);
    return { id: a.id, client: a.client, primary: a.primary, aliases: a.aliases, node: a.node, online: s !== undefined, sink: s?.sink.kind ?? null, lastSeen: a.lastSeen };
  }

  /** Stops delivering. The saved session list stays as it was, for the next start to restore. */
  close(): void {
    this.closed = true;
    for (const s of this.sessions.values()) s.sink.close();
    this.sessions.clear();
  }
}

function basename(path: string): string {
  const parts = path.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || "agent";
}
