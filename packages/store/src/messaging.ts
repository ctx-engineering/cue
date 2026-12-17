import { z } from "zod";
import { AgentIdSchema, MESSAGE_STATUSES, MessageIdSchema, type AgentId, type MessageId, type MessageStatus } from "@cue/core";

/** One long-lived harness session with a stable id; its names are aliases. */
export interface AgentRecord {
  readonly id: AgentId;
  /** The cue client the agent acts as. */
  readonly client: string;
  /** Harness session id (Claude Code's `session_id`); a resumed session maps back to the same agent. */
  readonly sessionId: string | null;
  /** Node whose `cued` hosts the session. */
  readonly node: string;
  readonly createdAt: string;
  readonly lastSeen: string;
  readonly retiredAt: string | null;
  /** Primary alias, used as the sender name; `null` while the agent holds none. */
  readonly primary: string | null;
  /** Every alias the agent holds, primary first, then oldest first. */
  readonly aliases: readonly string[];
}

export interface AliasRecord {
  readonly alias: string;
  readonly agentId: AgentId;
  readonly primary: boolean;
  readonly since: string;
  /** When the alias was released; it stays reserved for its agent for a while after. */
  readonly releasedAt: string | null;
}

export interface MessageRecord {
  readonly id: MessageId;
  readonly at: string;
  /** Verified cue client of the sender; `null` on a daemon without clients. */
  readonly fromClient: string | null;
  readonly fromAgent: AgentId | null;
  /** The sender's primary alias when it sent, for replies. */
  readonly fromAlias: string | null;
  readonly toAgent: AgentId;
  /** The alias the sender addressed. */
  readonly toAlias: string;
  readonly body: string;
  /** Where replies should go, when not the sender's alias. */
  readonly replyTo: string | null;
  readonly status: MessageStatus;
  /** How many times delivery to a live session was attempted. */
  readonly deliveries: number;
  readonly deliveredAt: string | null;
  readonly ackedAt: string | null;
}

export interface MessageQuery {
  readonly toAgent?: AgentId;
  readonly fromClient?: string;
  readonly fromAgent?: AgentId;
  readonly status?: readonly MessageStatus[];
  readonly limit?: number;
}

/** {@link Store.bindAlias} refused: the alias is held, or still reserved, for another agent. */
export class AliasTakenError extends Error {
  constructor(
    readonly alias: string,
    readonly heldBy: AgentId,
  ) {
    super(`alias ${alias} is held by another agent`);
    this.name = "AliasTakenError";
  }
}

export const MESSAGING_SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  client TEXT NOT NULL,
  session_id TEXT UNIQUE,
  node TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  retired_at TEXT
);
CREATE TABLE IF NOT EXISTS aliases (
  alias TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  since TEXT NOT NULL,
  released_at TEXT
);
CREATE INDEX IF NOT EXISTS aliases_agent ON aliases (agent_id);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  from_client TEXT,
  from_agent TEXT,
  from_alias TEXT,
  to_agent TEXT NOT NULL,
  to_alias TEXT NOT NULL,
  body TEXT NOT NULL,
  reply_to TEXT,
  status TEXT NOT NULL,
  deliveries INTEGER NOT NULL DEFAULT 0,
  delivered_at TEXT,
  acked_at TEXT
);
CREATE INDEX IF NOT EXISTS messages_to ON messages (to_agent, status, at);
CREATE INDEX IF NOT EXISTS messages_from ON messages (from_client, at);
`;

export const AgentRowSchema = z.object({
  id: AgentIdSchema,
  client: z.string(),
  session_id: z.string().nullable(),
  node: z.string(),
  created_at: z.string(),
  last_seen: z.string(),
  retired_at: z.string().nullable(),
});

export const AliasRowSchema = z.object({
  alias: z.string(),
  agent_id: AgentIdSchema,
  is_primary: z.number(),
  since: z.string(),
  released_at: z.string().nullable(),
});

export const MessageRowSchema = z.object({
  id: MessageIdSchema,
  at: z.string(),
  from_client: z.string().nullable(),
  from_agent: AgentIdSchema.nullable(),
  from_alias: z.string().nullable(),
  to_agent: AgentIdSchema,
  to_alias: z.string(),
  body: z.string(),
  reply_to: z.string().nullable(),
  status: z.enum(MESSAGE_STATUSES),
  deliveries: z.number(),
  delivered_at: z.string().nullable(),
  acked_at: z.string().nullable(),
});

/** History `data` of the messaging kinds: the row's full state, in column names. */
export const AgentStateSchema = AgentRowSchema;
export const AliasStateSchema = AliasRowSchema.extend({ is_primary: z.union([z.number(), z.boolean()]).transform(Number) });
export const MessageStateSchema = MessageRowSchema;

export function toAlias(row: z.infer<typeof AliasRowSchema>): AliasRecord {
  return { alias: row.alias, agentId: row.agent_id, primary: row.is_primary !== 0, since: row.since, releasedAt: row.released_at };
}

export function toMessage(row: z.infer<typeof MessageRowSchema>): MessageRecord {
  return {
    id: row.id,
    at: row.at,
    fromClient: row.from_client,
    fromAgent: row.from_agent,
    fromAlias: row.from_alias,
    toAgent: row.to_agent,
    toAlias: row.to_alias,
    body: row.body,
    replyTo: row.reply_to,
    status: row.status,
    deliveries: row.deliveries,
    deliveredAt: row.delivered_at,
    ackedAt: row.acked_at,
  };
}

/** SQL selecting a table row as the JSON a history row carries. */
export const AGENT_STATE_SQL = `json_object('id', id, 'client', client, 'session_id', session_id, 'node', node,
  'created_at', created_at, 'last_seen', last_seen, 'retired_at', retired_at)`;
export const ALIAS_STATE_SQL = `json_object('alias', alias, 'agent_id', agent_id, 'is_primary', is_primary, 'since', since,
  'released_at', released_at)`;
export const MESSAGE_STATE_SQL = `json_object('id', id, 'at', at, 'from_client', from_client, 'from_agent', from_agent,
  'from_alias', from_alias, 'to_agent', to_agent, 'to_alias', to_alias, 'body', body, 'reply_to', reply_to,
  'status', status, 'deliveries', deliveries, 'delivered_at', delivered_at, 'acked_at', acked_at)`;

/** SQL rank of `messages.status`, for merges that never move a message backwards. */
export const STATUS_RANK_SQL = (col: string) =>
  `CASE ${col} WHEN 'pending' THEN 0 WHEN 'delivered' THEN 1 WHEN 'undeliverable' THEN 2 WHEN 'acked' THEN 3 END`;
