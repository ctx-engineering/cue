import { randomBytes } from "node:crypto";
import { z } from "zod";

/**
 * Agent messaging: an agent is one long-lived harness session (a Claude Code
 * session today) with a stable id. Names are aliases of that id: renaming adds
 * an alias, so messages to any alias the agent holds reach the same receiver.
 */

/** An agent id, e.g. `agt-3f2a9c01b7de`. */
export type AgentId = string & { readonly __brand: "AgentId" };
/** A message id, e.g. `msg-20261217-0a1b2c3d4e`. Sorts by day. */
export type MessageId = string & { readonly __brand: "MessageId" };

const AGENT_ID_RE = /^agt-[0-9a-f]{12}$/;
const MESSAGE_ID_RE = /^msg-[0-9]{8}-[0-9a-f]{10}$/;

export const isAgentId = (value: string): value is AgentId => AGENT_ID_RE.test(value);
export const isMessageId = (value: string): value is MessageId => MESSAGE_ID_RE.test(value);

export function parseAgentId(value: string): AgentId {
  if (!isAgentId(value)) throw new Error(`invalid agent id: ${value}`);
  return value;
}

export function parseMessageId(value: string): MessageId {
  if (!isMessageId(value)) throw new Error(`invalid message id: ${value}`);
  return value;
}

export function newAgentId(): AgentId {
  return parseAgentId(`agt-${randomBytes(6).toString("hex")}`);
}

export function newMessageId(now: Date = new Date()): MessageId {
  const day = now.toISOString().slice(0, 10).replaceAll("-", "");
  return parseMessageId(`msg-${day}-${randomBytes(5).toString("hex")}`);
}

export const AgentIdSchema = z.custom<AgentId>((v) => typeof v === "string" && isAgentId(v), "invalid agent id");
export const MessageIdSchema = z.custom<MessageId>((v) => typeof v === "string" && isMessageId(v), "invalid message id");

/** One alias segment: lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
const SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A full alias: `<client>/<name>`. */
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;

export const isAlias = (value: string): boolean => ALIAS_RE.test(value);

export const AliasSchema = z.string().refine(isAlias, "an alias is <client>/<name>: lowercase letters, digits, '.', '_' or '-'");

/**
 * Turns free text (a folder name, a Claude session name) into one alias
 * segment: lowercased, runs of other characters become `-`, trimmed to 64.
 * Returns `null` when nothing usable is left.
 */
export function slugSegment(text: string): string | null {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64)
    .replace(/[-.]+$/, "");
  return SEGMENT_RE.test(slug) ? slug : null;
}

/** `<client>/<slug(name)>`, or `null` when either part has nothing usable. */
export function makeAlias(client: string, name: string): string | null {
  const c = slugSegment(client);
  const n = slugSegment(name);
  return c === null || n === null ? null : `${c}/${n}`;
}

/** Whether `alias` matches one of `patterns`: exact aliases, or prefixes ending in `*`. */
export function aliasMatches(alias: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith("*") ? alias.startsWith(p.slice(0, -1)) : alias === p));
}

/** Delivery states. They only move forward, except that a late ack ends `undeliverable`. */
export const MESSAGE_STATUSES = ["pending", "delivered", "acked", "undeliverable"] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

/** Rank used to merge message states: the higher one wins. */
export const MESSAGE_STATUS_RANK: Readonly<Record<MessageStatus, number>> = { pending: 0, delivered: 1, undeliverable: 2, acked: 3 };
