import type { ActorRef } from "libeam";
import type { SignedRequest } from "@cue/core";
import type { AuditRecord, MessageRecord, StoredEvent } from "@cue/store";
import type { AgentView, SendReply } from "./messaging/service.js";
import type { CancelReply, SubmitReply } from "./actors/gateway.js";
import type { JobRecordView, SchedulerStats } from "./types.js";

/**
 * Wire protocol of the Gateway. This module has no runtime dependencies on the
 * daemon (types only), so clients can import `@cue/daemon/protocol` without
 * loading the store or the actors.
 */

// Agent messaging helpers for the CLI: they depend only on node built-ins and zod.
export { AgentSocketUnavailable, connectAgentSocket, defaultAgentSocket, type AgentSocketClient, type PushedMessage } from "./messaging/client.js";
export { readClaudeRegistry, userSessionName, CLAUDE_MIN_VERSION } from "./messaging/claude.js";

/** Registered name of the hub's Gateway, the one older clients look up. */
export const GATEWAY_NAME = "cue.gateway";

/** Role every daemon joins the cluster with; CLI nodes have none. */
export const CUED_ROLE = "cued";

/** Per-node actor names: libeam keeps one actor per name cluster-wide, so each daemon registers its own. */
export const nodeActor = {
  gateway: (node: string) => `cue.gateway:${node}`,
  scheduler: (node: string) => `cue.scheduler:${node}`,
  history: (node: string) => `cue.history:${node}`,
  files: (node: string) => `cue.files:${node}`,
} as const;

export type GatewayMethod = "ping" | "submit" | "status" | "list" | "cancel" | "logs" | "events" | "stats" | "audit" | "send" | "receive" | "sent";

/** Wraps a call's arguments into the request the Gateway expects, signing it when the client has a key. */
export type Signer = (method: string, args: readonly unknown[]) => SignedRequest;

/** For daemons without `clients`: requests carry no signature. */
export const unsigned: Signer = (_method, args) => ({ auth: null, args: [...args] });

/** Typed Gateway calls, each resolving to the handler's reply. */
export interface GatewayClient {
  ping(): Promise<"pong">;
  submit(spec: unknown): Promise<SubmitReply>;
  status(id: string): Promise<JobRecordView | null>;
  list(query?: { limit?: number; status?: readonly string[]; requester?: string }): Promise<readonly JobRecordView[]>;
  cancel(id: string): Promise<CancelReply>;
  logs(query: { id: string; lines?: number }): Promise<string[]>;
  events(query: { id: string; afterSeq?: number }): Promise<readonly StoredEvent[]>;
  stats(): Promise<SchedulerStats>;
  audit(query?: { limit?: number; client?: string }): Promise<readonly AuditRecord[]>;
  /** Agent messaging (verb `send`): send to an alias. */
  send(input: { to: string; body: string; replyTo?: string }): Promise<SendReply>;
  /** Agent messaging (verb `send`): the agents there are, and whether they are online. */
  agents(): Promise<readonly AgentView[]>;
  /** Agent messaging (verb `receive`): an agent's unacked messages (all with `all`), oldest first. Never acks. */
  inbox(query: { agent: string; all?: boolean; limit?: number }): Promise<readonly MessageRecord[]>;
  /** Agent messaging (verb `receive`): acks messages to `agent`. */
  ack(input: { agent: string; ids: readonly string[] }): Promise<readonly string[]>;
  /** Agent messaging (verb `sent`): messages this client sent, newest first. */
  sent(query?: { limit?: number }): Promise<readonly MessageRecord[]>;
}

/**
 * Wraps any reference to the Gateway (local or remote). Always sends the
 * explicit `{ method, args }` message form, with one argument: the (signed)
 * request. A remote ref returned by `getActorByName` is an untyped `ActorRef`,
 * whose `call(a, b)` would read the second argument as a timeout.
 */
export function gatewayClient(ref: ActorRef, options: { signer?: Signer; timeoutMs?: number } = {}): GatewayClient {
  const signer = options.signer ?? unsigned;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const call = (method: GatewayMethod, args: unknown[]) => ref.call({ method, args: [signer(method, args)] }, timeoutMs);
  return {
    ping: () => ref.call({ method: "ping", args: [] }, timeoutMs),
    submit: (spec) => call("submit", [spec]),
    status: (id) => call("status", [id]),
    list: (query) => call("list", query === undefined ? [] : [query]),
    cancel: (id) => call("cancel", [id]),
    logs: (query) => call("logs", [query]),
    events: (query) => call("events", [query]),
    stats: () => call("stats", []),
    audit: (query) => call("audit", query === undefined ? [] : [query]),
    send: (input) => call("send", [{ op: "send", ...input }]),
    agents: () => call("send", [{ op: "agents" }]),
    inbox: (query) => call("receive", [{ op: "inbox", ...query }]),
    ack: (input) => call("receive", [{ op: "ack", ...input }]),
    sent: (query) => call("sent", [query ?? {}]),
  };
}
