import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import {
  JOB_STATUSES,
  JobIdSchema,
  JobResultSchema,
  JobSpecSchema,
  PHASES,
  newAgentId,
  isTerminal,
  type JobId,
  type JobResult,
  type JobSpec,
  type JobStatus,
  type Phase,
  type AgentId,
  type MessageId,
} from "@cue/core";
import {
  AGENT_STATE_SQL,
  ALIAS_STATE_SQL,
  AgentRowSchema,
  AgentStateSchema,
  AliasRowSchema,
  AliasStateSchema,
  AliasTakenError,
  MESSAGE_STATE_SQL,
  MESSAGING_SCHEMA,
  MessageRowSchema,
  MessageStateSchema,
  STATUS_RANK_SQL,
  toAlias,
  toMessage,
  type AgentRecord,
  type AliasRecord,
  type MessageQuery,
  type MessageRecord,
} from "./messaging.js";

export * from "./messaging.js";

/** A row in the `jobs` table. The store is the source of truth; actors are rebuilt from it at boot. */
export interface JobRecord {
  readonly id: JobId;
  readonly spec: JobSpec;
  /** Verified client that submitted the job; `null` when the Gateway ran without clients. */
  readonly client: string | null;
  readonly status: JobStatus;
  readonly phase: Phase | null;
  /** Ordered pool keys from the router. */
  readonly candidates: readonly string[];
  readonly pool: string | null;
  readonly attempt: number;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  /** Node that last leased the job (where its files are); kept after it finishes. */
  readonly node: string | null;
  readonly cancelRequested: boolean;
  /** Set once the job reaches a terminal status. */
  readonly result: JobResult | null;
}

/** A granted lease. Every write by the holder must present `fence`; stale holders are rejected. */
export interface Lease {
  readonly jobId: JobId;
  readonly owner: string;
  readonly fence: number;
  readonly expiresAt: number;
}

export interface StoredEvent {
  readonly seq: number;
  readonly jobId: JobId;
  readonly at: string;
  readonly type: string;
  readonly data: unknown;
}

export interface ListQuery {
  readonly status?: readonly JobStatus[];
  readonly requester?: string;
  readonly client?: string;
  readonly limit?: number;
}

export interface LeaseQuery {
  readonly pool: string;
  readonly owner: string;
  readonly ttlMs: number;
  readonly now: number;
  /**
   * Pools that can start a job right now. A job is only eligible for `pool` when
   * no candidate it prefers over `pool` is in this list, so work stays on the
   * preferred pool while it has room. Omitted: preference is not enforced.
   */
  readonly available?: readonly string[];
  /**
   * Configured lanes. A job in a disabled lane, or in one whose leased and running
   * jobs already reach its `concurrency`, is skipped. Counted inside the lease's
   * own transaction, so concurrent callers cannot overshoot a cap.
   */
  readonly lanes?: Readonly<Record<string, LaneLimit>>;
}

export interface LaneLimit {
  readonly concurrency: number;
  readonly enabled: boolean;
}

/** What {@link isEligible} checks: the lease query with lanes already resolved to the blocked ones. */
export interface EligibilityQuery extends Pick<LeaseQuery, "pool" | "available"> {
  /** Lanes that may not start jobs (disabled or at their concurrency cap). */
  readonly blockedLanes?: readonly string[];
}

/** One Gateway call as recorded in the audit log. */
export interface AuditRecord {
  readonly seq: number;
  readonly at: string;
  /** Client name, `null` for unsigned calls (open mode or rejected without a known client). */
  readonly client: string | null;
  readonly method: string;
  readonly ok: boolean;
  /** Why the call was rejected or failed; `null` on success. */
  readonly reason: string | null;
  readonly jobId: string | null;
}

/**
 * One row of the append-only history. Every change to a job, pool pause, event
 * and audit record is written here in the same transaction as the table it
 * changes, so the `jobs`, `pool_state`, `events` and `audit` tables are
 * projections of the history and another store can rebuild them with
 * {@link Store.applyHistory}. `(origin, seq)` identifies a row across nodes.
 */
export interface HistoryRow {
  /** Node that wrote the row. */
  readonly origin: string;
  /** Per-origin sequence, from 1 without gaps. */
  readonly seq: number;
  readonly at: string;
  readonly kind: HistoryKind;
  readonly jobId: string | null;
  /**
   * `job`: the job's full state after the change (lease expiry and holder runtime
   * excluded: those stay with the lease holder). `pause`: `{ pool, until }`.
   * `event`: `{ type, data }`. `audit`: the audit record without its local `seq`.
   * `agent`, `alias` and `message`: the row's full state in column names. A
   * message's status only moves forward when rows are merged.
   */
  readonly data: unknown;
}

export const HISTORY_KINDS = ["job", "pause", "event", "audit", "agent", "alias", "message"] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];

/** Whether a queued job may be leased by `pool` under a {@link LeaseQuery}. */
export function isEligible(
  job: { readonly candidates: readonly string[]; readonly lane?: string | undefined },
  query: EligibilityQuery,
): boolean {
  const at = job.candidates.indexOf(query.pool);
  if (at < 0) return false;
  if (job.lane !== undefined && query.blockedLanes?.includes(job.lane)) return false;
  const available = query.available;
  if (available === undefined) return true;
  return !job.candidates.slice(0, at).some((p) => available.includes(p));
}

/** A write was attempted with a lease the store no longer honours (expired and reclaimed, or superseded). */
export class StaleLeaseError extends Error {
  constructor(readonly lease: Lease) {
    super(`stale lease for ${lease.jobId} (owner ${lease.owner}, fence ${lease.fence})`);
    this.name = "StaleLeaseError";
  }
}

/**
 * Persistence port. The SQLite implementation uses node:sqlite in WAL mode;
 * anything else (Postgres for multi-host) can implement the same interface
 * and must pass the same contract tests.
 */
export interface Store {
  insertJob(input: { id: JobId; spec: JobSpec; candidates: readonly string[]; client?: string | null }): JobRecord;
  /** Queued, leased or running jobs submitted by `client`. */
  countUnfinished(client: string): number;
  /**
   * Records a request nonce until `expiresAt` (epoch ms). Returns false when the
   * nonce was already used by this client and has not expired. Prunes expired nonces.
   */
  useNonce(input: { client: string; nonce: string; expiresAt: number; now: number }): boolean;
  appendAudit(input: { client: string | null; method: string; ok: boolean; reason: string | null; jobId: string | null }): AuditRecord;
  /** Newest first. */
  readAudit(input: { limit?: number; client?: string }): readonly AuditRecord[];
  getJob(id: JobId): JobRecord | null;
  /** Newest first. */
  listJobs(query: ListQuery): readonly JobRecord[];
  /**
   * Atomically take the best queued job that can run on `pool` (lowest priority,
   * then oldest), bumping its fence and its attempt counter. See {@link LeaseQuery}
   * for preference order and lane caps. Returns null while the pool's recorded
   * pause (see {@link Store.pauseAndRequeue}) lasts past `now`.
   */
  leaseNext(input: LeaseQuery): Lease | null;
  /** Sum of `costUsd` over jobs that finished on `pool` at or after `since` (epoch ms). */
  spendSince(input: { pool: string; since: number }): number;
  /** Leased or running jobs per lane (jobs without a lane are not counted). */
  activeLaneCounts(): Readonly<Record<string, number>>;
  /** Leased or running jobs per pool. */
  activePoolCounts(): Readonly<Record<string, number>>;
  /** Persisted rate-limit pauses: pool key to epoch ms. */
  poolPauses(): Readonly<Record<string, number>>;
  /** Records (or with `null` clears) a pool's pause so it survives a restart. */
  setPoolPause(input: { pool: string; until: number | null }): void;
  /**
   * A rate limit, in one transaction: pauses `pool` until `until` and hands the
   * job back to the queue with its attempt refunded, so no lease can take it for
   * the paused pool in between. The pause is kept even when the lease turns out
   * to be stale; then {@link StaleLeaseError} is thrown after the commit.
   */
  pauseAndRequeue(input: { lease: Lease; pool: string; until: number | null }): void;
  /** Extends a live lease. Throws {@link StaleLeaseError} if the lease was superseded. */
  renewLease(input: { lease: Lease; ttlMs: number; now: number }): Lease;
  /** Write-ahead phase change: recorded before the phase's side effects start. `run` marks the job running. */
  setPhase(input: { lease: Lease; phase: Phase }): void;
  /** Records the terminal result and releases the lease. */
  finish(input: { lease: Lease; result: JobResult }): void;
  /**
   * Puts a leased job back in the queue and releases the lease. With
   * `refundAttempt` (rate limits, shutdown) the attempt doesn't count.
   */
  requeue(input: { lease: Lease; refundAttempt?: boolean }): void;
  /**
   * Cancels a queued job immediately; flags a leased or running job so its
   * holder stops it. Terminal jobs are returned unchanged. `null` if unknown.
   */
  requestCancel(id: JobId): JobRecord | null;
  /** Expired leases, for recovery at boot and on every scheduler tick. */
  expiredLeases(now: number): readonly Lease[];
  /** Live (leased or running) leases held by `owner`, so a restarted node can adopt its jobs. */
  activeLeases(owner: string): readonly (Lease & { readonly pool: string })[];
  /**
   * Holder-private runtime data for the current attempt (process handle,
   * output offset, ...), kept so a restarted holder can reattach. Fenced.
   */
  setRuntime(input: { lease: Lease; runtime: unknown }): void;
  getRuntime(id: JobId): unknown;
  /**
   * Jobs whose local runtime names a harness process that wasn't seen to exit:
   * the ones a restarted node must either adopt or stop. Runtime is never
   * replicated, so these are always this node's own processes.
   */
  unexitedRuntimes(): readonly { readonly jobId: JobId; readonly runtime: unknown }[];
  /**
   * Forgets the harness process recorded in a job's local runtime, once it is known
   * to be gone (or was just killed), so a reused pgid is never signalled later. Local
   * and unfenced: it records a fact about this node's processes, not job state.
   */
  forgetHandle(id: JobId): void;
  /**
   * Atomically requeues every job whose lease expired before `now`, fencing
   * out the old holders, and returns the leases it revoked. Jobs flagged for
   * cancellation become `cancelled` instead.
   */
  reclaimExpired(now: number): readonly Lease[];
  appendEvent(input: { jobId: JobId; type: string; data: unknown }): StoredEvent;
  readEvents(input: { jobId: JobId; afterSeq?: number; limit?: number }): readonly StoredEvent[];
  /** This store's origin: the node id its own history rows carry. */
  readonly origin: string;
  /** History rows of `origin` (default: all origins) after `afterSeq`, oldest first. */
  readHistory(input: { origin?: string; afterSeq?: number; limit?: number }): readonly HistoryRow[];
  /** Highest seq held per origin. */
  historyVector(): Readonly<Record<string, number>>;
  /**
   * Rows this store holds that a peer with `vector` lacks: for every origin, the
   * rows after `vector[origin]` (all of them for origins missing from it), at most
   * `limit` per origin, ordered by origin then seq.
   */
  historyAfter(vector: Readonly<Record<string, number>>, limit?: number): readonly HistoryRow[];
  /**
   * Applies rows written by other stores, in seq order per origin. A row is
   * recorded and projected only when it is the next one for its origin, so the
   * vector never skips a gap: rows already held, rows past a gap and this store's
   * own rows are ignored. An event whose job isn't held yet stops its origin
   * until the job's row arrives (from the lease authority's origin), so applying
   * the same rows again later completes them. Idempotent; returns how many rows
   * were new.
   */
  applyHistory(rows: readonly HistoryRow[]): number;

  // Agent messaging. Agents, aliases and messages are history rows like jobs.

  /** The agent a harness session registered as, if any (retired agents included). */
  agentBySession(sessionId: string): AgentRecord | null;
  getAgent(id: AgentId): AgentRecord | null;
  createAgent(input: { client: string; sessionId: string | null; node: string }): AgentRecord;
  /** Records that the agent's session was seen now (register, resume). */
  touchAgent(id: AgentId): void;
  /** Moves the agent to a new harness session id (Claude Code `/clear` keeps the process, not the id). */
  setAgentSession(input: { id: AgentId; sessionId: string }): void;
  /** Agents that are not retired, oldest first. */
  listAgents(query?: { client?: string }): readonly AgentRecord[];
  /** An alias's row, released or not. */
  aliasInfo(alias: string): AliasRecord | null;
  /**
   * Binds `alias` to `agentId`; with `primary` it becomes the agent's primary
   * alias and the previous primary stays as a plain alias. Throws
   * {@link AliasTakenError} when another agent holds the alias, or released it
   * less than `reserveMs` ago. Rebinding an alias the agent already holds only
   * updates `primary`.
   */
  bindAlias(input: { alias: string; agentId: AgentId; primary: boolean; reserveMs: number }): AliasRecord;
  /** Releases an alias the agent holds; returns false when it doesn't hold it. A released primary is replaced by the agent's oldest alias. */
  releaseAlias(input: { alias: string; agentId: AgentId }): boolean;
  insertMessage(input: {
    id: MessageId;
    fromClient: string | null;
    fromAgent: AgentId | null;
    fromAlias: string | null;
    toAgent: AgentId;
    toAlias: string;
    body: string;
    replyTo: string | null;
  }): MessageRecord;
  getMessage(id: MessageId): MessageRecord | null;
  /** Counts a delivery attempt; a pending message becomes delivered. `null` if unknown. */
  markDelivered(id: MessageId): MessageRecord | null;
  /** The receiving session queued the message. `null` if unknown. */
  ackMessage(id: MessageId): MessageRecord | null;
  /** Gives up on an unacked message. `null` if unknown. */
  markUndeliverable(id: MessageId): MessageRecord | null;
  /** Pending and delivered messages to `agentId`, oldest first. */
  unacked(agentId: AgentId): readonly MessageRecord[];
  /** Newest first. */
  listMessages(query: MessageQuery): readonly MessageRecord[];
  close(): void;
}

/**
 * The operations that change a job's lease or state, or a pool's pause. In a
 * cluster these are granted by one lease authority (M5: the configured hub), so
 * callers reach them asynchronously; {@link localLeaseStore} serves them from a
 * local {@link Store}.
 */
export interface LeaseStore {
  insertJob(input: { id: JobId; spec: JobSpec; candidates: readonly string[]; client?: string | null }): Promise<JobRecord>;
  leaseNext(input: LeaseQuery): Promise<Lease | null>;
  renewLease(input: { lease: Lease; ttlMs: number; now: number }): Promise<Lease>;
  setPhase(input: { lease: Lease; phase: Phase }): Promise<void>;
  finish(input: { lease: Lease; result: JobResult }): Promise<void>;
  requeue(input: { lease: Lease; refundAttempt?: boolean }): Promise<void>;
  pauseAndRequeue(input: { lease: Lease; pool: string; until: number | null }): Promise<void>;
  requestCancel(id: JobId): Promise<JobRecord | null>;
  reclaimExpired(now: number): Promise<readonly Lease[]>;
  setPoolPause(input: { pool: string; until: number | null }): Promise<void>;
}

export const LEASE_METHODS = [
  "insertJob",
  "leaseNext",
  "renewLease",
  "setPhase",
  "finish",
  "requeue",
  "pauseAndRequeue",
  "requestCancel",
  "reclaimExpired",
  "setPoolPause",
] as const satisfies readonly (keyof LeaseStore & keyof Store)[];

/** What every node reads and appends locally: the store without the lease operations. */
export type HistoryStore = Omit<Store, (typeof LEASE_METHODS)[number]>;

/** Serves the lease operations from a local store (single node, or the hub itself). */
export function localLeaseStore(store: Store): LeaseStore {
  return {
    insertJob: async (input) => store.insertJob(input),
    leaseNext: async (input) => store.leaseNext(input),
    renewLease: async (input) => store.renewLease(input),
    setPhase: async (input) => store.setPhase(input),
    finish: async (input) => store.finish(input),
    requeue: async (input) => store.requeue(input),
    pauseAndRequeue: async (input) => store.pauseAndRequeue(input),
    requestCancel: async (id) => store.requestCancel(id),
    reclaimExpired: async (now) => store.reclaimExpired(now),
    setPoolPause: async (input) => store.setPoolPause(input),
  };
}

export const SCHEMA_VERSION = 6;

const AUTH_SCHEMA = `
CREATE TABLE IF NOT EXISTS nonces (
  client TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (client, nonce)
);
CREATE INDEX IF NOT EXISTS nonces_expires ON nonces (expires);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  client TEXT,
  method TEXT NOT NULL,
  ok INTEGER NOT NULL,
  reason TEXT,
  job_id TEXT
);
CREATE INDEX IF NOT EXISTS jobs_client ON jobs (client, status);
`;

const POOL_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS pool_state (
  pool TEXT PRIMARY KEY,
  paused_until INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_finished ON jobs (pool, finished_at) WHERE finished_at IS NOT NULL;
`;

const HISTORY_SCHEMA = `
CREATE TABLE IF NOT EXISTS history (
  origin TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  job_id TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (origin, seq)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS history_job ON history (job_id) WHERE job_id IS NOT NULL;
`;

/** Schema of the SQLite store (version {@link SCHEMA_VERSION}). */
export const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  spec TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT,
  candidates TEXT NOT NULL,
  pool TEXT,
  priority INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result TEXT,
  runtime TEXT,
  client TEXT,
  node TEXT
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs (status, priority, created_at);
CREATE INDEX IF NOT EXISTS jobs_lease ON jobs (lease_expires) WHERE lease_owner IS NOT NULL;
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, seq);
${POOL_STATE_SCHEMA}${AUTH_SCHEMA}${HISTORY_SCHEMA}${MESSAGING_SCHEMA}`;

/** Parses a JSON text column, then validates it with `schema`. */
const json = <T extends z.ZodType>(schema: T) =>
  z.string().transform((text, ctx) => {
    try {
      const value: unknown = JSON.parse(text);
      return value;
    } catch {
      ctx.addIssue({ code: "custom", message: "invalid JSON" });
      return z.NEVER;
    }
  }).pipe(schema);

const JobRowSchema = z.object({
  id: JobIdSchema,
  spec: json(JobSpecSchema),
  status: z.enum(JOB_STATUSES),
  phase: z.enum(PHASES).nullable(),
  candidates: json(z.array(z.string())),
  pool: z.string().nullable(),
  attempt: z.number(),
  fence: z.number(),
  lease_owner: z.string().nullable(),
  lease_expires: z.number().nullable(),
  cancel_requested: z.number(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  result: json(JobResultSchema).nullable(),
  runtime: json(z.unknown()).nullable(),
  client: z.string().nullable(),
  node: z.string().nullable(),
});
type JobRow = z.infer<typeof JobRowSchema>;

const LeaseRowSchema = JobRowSchema.pick({ id: true, lease_owner: true, fence: true, lease_expires: true });
const PoolLeaseRowSchema = LeaseRowSchema.extend({ pool: z.string() });
const EventRowSchema = z.object({
  seq: z.number(),
  job_id: JobIdSchema,
  at: z.string(),
  type: z.string(),
  data: json(z.unknown()),
});
const CandidateRowSchema = z.object({ id: z.string(), candidates: json(z.array(z.string())), lane: z.string().nullable() });
const SumRowSchema = z.object({ total: z.number().nullable() });
const LaneCountRowSchema = z.object({ lane: z.string(), n: z.number() });
const PauseRowSchema = z.object({ pool: z.string(), paused_until: z.number() });
const CountRowSchema = z.object({ n: z.number() });
const AuditRowSchema = z.object({
  seq: z.number(),
  at: z.string(),
  client: z.string().nullable(),
  method: z.string(),
  ok: z.number(),
  reason: z.string().nullable(),
  job_id: z.string().nullable(),
});
const VersionRowSchema = z.object({ user_version: z.number() });
const HistoryRowSchema = z.object({
  origin: z.string(),
  seq: z.number(),
  at: z.string(),
  kind: z.enum(HISTORY_KINDS),
  job_id: z.string().nullable(),
  data: json(z.unknown()),
});
const VectorRowSchema = z.object({ origin: z.string(), seq: z.number() });

/** The replicated state of a job: every column but the lease expiry and the holder's runtime. */
const JobStateSchema = z.object({
  id: JobIdSchema,
  spec: JobSpecSchema,
  status: z.enum(JOB_STATUSES),
  phase: z.enum(PHASES).nullable(),
  candidates: z.array(z.string()),
  pool: z.string().nullable(),
  priority: z.number(),
  attempt: z.number(),
  fence: z.number(),
  lease_owner: z.string().nullable(),
  cancel_requested: z.number(),
  created_at: z.string(),
  started_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  result: JobResultSchema.nullable(),
  client: z.string().nullable(),
  node: z.string().nullable(),
});
const PauseStateSchema = z.object({ pool: z.string(), until: z.number().nullable() });
const EventStateSchema = z.object({ type: z.string(), data: z.unknown() });
const AuditStateSchema = z.object({
  at: z.string(),
  client: z.string().nullable(),
  method: z.string(),
  ok: z.boolean(),
  reason: z.string().nullable(),
  jobId: z.string().nullable(),
});

/** SQL selecting a job's replicated state as JSON (see {@link JobStateSchema}). */
const JOB_STATE_SQL = `json_object(
  'id', id, 'spec', json(spec), 'status', status, 'phase', phase, 'candidates', json(candidates),
  'pool', pool, 'priority', priority, 'attempt', attempt, 'fence', fence, 'lease_owner', lease_owner,
  'cancel_requested', cancel_requested, 'created_at', created_at, 'started_at', started_at,
  'finished_at', finished_at, 'result', json(result), 'client', client, 'node', node)`;

const ACTIVE = `status IN ('leased', 'running')`;

function toRecord(row: JobRow): JobRecord {
  return {
    id: row.id,
    spec: row.spec,
    client: row.client,
    status: row.status,
    phase: row.phase,
    candidates: row.candidates,
    pool: row.pool,
    attempt: row.attempt,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    node: row.node,
    cancelRequested: row.cancel_requested !== 0,
    result: row.result,
  };
}

function toLease(row: z.infer<typeof LeaseRowSchema>): Lease {
  return { jobId: row.id, owner: row.lease_owner ?? "", fence: row.fence, expiresAt: row.lease_expires ?? 0 };
}

function toAudit(row: z.infer<typeof AuditRowSchema>): AuditRecord {
  return { seq: row.seq, at: row.at, client: row.client, method: row.method, ok: row.ok !== 0, reason: row.reason, jobId: row.job_id };
}

function toEvent(row: z.infer<typeof EventRowSchema>): StoredEvent {
  return { seq: row.seq, jobId: row.job_id, at: row.at, type: row.type, data: row.data };
}

const isoAt = (ms: number) => new Date(ms).toISOString();

export interface SqliteStoreOptions {
  /** Milliseconds a writer waits on a locked database before failing. Default 5000. */
  readonly busyTimeoutMs?: number;
  /** Origin of the history rows this store writes: the node id. Default `local`. */
  readonly origin?: string;
  /** Clock for timestamps the store writes itself (epoch ms). Default `Date.now`. */
  readonly now?: () => number;
}

/** Opens (and migrates) a SQLite store. Use `:memory:` for tests. */
export function openSqliteStore(path: string, options: SqliteStoreOptions = {}): Store {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  const origin = options.origin ?? "local";
  const now = options.now ?? Date.now;
  migrate(db, origin, now);
  return new SqliteStore(db, origin, now);
}

function migrate(db: DatabaseSync, origin: string, now: () => number): void {
  const version = VersionRowSchema.parse(db.prepare("PRAGMA user_version").get()).user_version;
  if (version > SCHEMA_VERSION) {
    throw new Error(`store schema v${version} is newer than this cue (v${SCHEMA_VERSION})`);
  }
  if (version < SCHEMA_VERSION) {
    tx(db, () => {
      if (version === 0) db.exec(SQLITE_SCHEMA);
      if (version === 1) db.exec("ALTER TABLE jobs ADD COLUMN runtime TEXT");
      if (version >= 1 && version < 3) db.exec(POOL_STATE_SCHEMA);
      if (version >= 1 && version < 4) {
        db.exec("ALTER TABLE jobs ADD COLUMN client TEXT");
        db.exec(AUTH_SCHEMA);
      }
      if (version >= 1 && version < 5) {
        db.exec("ALTER TABLE jobs ADD COLUMN node TEXT");
        // Before M5 a store belonged to one node, so every job that was ever leased ran on this one.
        db.prepare("UPDATE jobs SET node = COALESCE(lease_owner, ?) WHERE lease_owner IS NOT NULL OR attempt > 0").run(origin);
        db.exec(HISTORY_SCHEMA);
        backfillHistory(db, origin, isoAt(now()));
      }
      if (version >= 1 && version < 6) db.exec(MESSAGING_SCHEMA);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }
}

/**
 * Writes history rows for state that predates the history table (schema v4):
 * every job, recorded pause, event and audit record, in that order.
 */
function backfillHistory(db: DatabaseSync, origin: string, at: string): void {
  let seq = 0;
  const insert = db.prepare("INSERT INTO history (origin, seq, at, kind, job_id, data) VALUES (?, ?, ?, ?, ?, ?)");
  for (const raw of db.prepare(`SELECT id, ${JOB_STATE_SQL} AS state FROM jobs ORDER BY rowid`).all()) {
    const row = z.object({ id: z.string(), state: z.string() }).parse(raw);
    insert.run(origin, ++seq, at, "job", row.id, row.state);
  }
  for (const raw of db.prepare("SELECT pool, paused_until FROM pool_state WHERE paused_until IS NOT NULL ORDER BY pool").all()) {
    const row = PauseRowSchema.parse(raw);
    insert.run(origin, ++seq, at, "pause", null, JSON.stringify({ pool: row.pool, until: row.paused_until }));
  }
  for (const raw of db.prepare("SELECT * FROM events ORDER BY seq").all()) {
    const row = EventRowSchema.parse(raw);
    insert.run(origin, ++seq, row.at, "event", row.job_id, JSON.stringify({ type: row.type, data: row.data }));
  }
  for (const raw of db.prepare("SELECT * FROM audit ORDER BY seq").all()) {
    const a = toAudit(AuditRowSchema.parse(raw));
    insert.run(origin, ++seq, a.at, "audit", a.jobId, JSON.stringify({ at: a.at, client: a.client, method: a.method, ok: a.ok, reason: a.reason, jobId: a.jobId }));
  }
}

/**
 * Runs `fn` in an IMMEDIATE transaction so concurrent writers serialise at BEGIN.
 * Inside a transaction already open on `db`, `fn` joins it.
 */
function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

class SqliteStore implements Store {
  constructor(
    private readonly db: DatabaseSync,
    readonly origin: string,
    private readonly now: () => number,
  ) {}

  private iso(): string {
    return isoAt(this.now());
  }

  /** Appends one of this store's own history rows; call inside the transaction that made the change. */
  private append(kind: HistoryKind, jobId: string | null, data: string, at: string = this.iso()): void {
    const row = CountRowSchema.parse(this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM history WHERE origin = ?").get(this.origin));
    this.run("INSERT INTO history (origin, seq, at, kind, job_id, data) VALUES (?, ?, ?, ?, ?, ?)", this.origin, row.n + 1, at, kind, jobId, data);
  }

  /** Records the job's current replicated state in the history. */
  private recordJob(id: string): void {
    const row = z.object({ state: z.string() }).parse(this.db.prepare(`SELECT ${JOB_STATE_SQL} AS state FROM jobs WHERE id = ?`).get(id));
    this.append("job", id, row.state);
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  private job(id: string): JobRow | undefined {
    const row = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return row === undefined ? undefined : JobRowSchema.parse(row);
  }

  /** Runs a fenced update; throws {@link StaleLeaseError} if it touched no row. */
  private fenced(lease: Lease, set: string, ...params: SQLInputValue[]): void {
    const changed = this.run(
      `UPDATE jobs SET ${set} WHERE id = ? AND fence = ? AND lease_owner = ? AND ${ACTIVE}`,
      ...params,
      lease.jobId,
      lease.fence,
      lease.owner,
    );
    if (changed === 0) throw new StaleLeaseError(lease);
  }

  insertJob(input: { id: JobId; spec: JobSpec; candidates: readonly string[]; client?: string | null }): JobRecord {
    return tx(this.db, () => this.insertJobTx(input));
  }

  private insertJobTx(input: { id: JobId; spec: JobSpec; candidates: readonly string[]; client?: string | null }): JobRecord {
    // A retried insert (its first reply was lost) returns the job it created; a different job under the same id is an error.
    const existing = this.db.prepare("SELECT spec FROM jobs WHERE id = ?").get(input.id);
    if (existing !== undefined) {
      const row = this.job(input.id);
      if (row && z.object({ spec: z.string() }).parse(existing).spec === JSON.stringify(input.spec)) return toRecord(row);
      throw new Error(`job ${input.id} already exists with a different spec`);
    }
    this.run(
      `INSERT INTO jobs (id, spec, status, candidates, priority, created_at, client) VALUES (?, ?, 'queued', ?, ?, ?, ?)`,
      input.id,
      JSON.stringify(input.spec),
      JSON.stringify(input.candidates),
      input.spec.priority,
      this.iso(),
      input.client ?? null,
    );
    this.recordJob(input.id);
    const row = this.job(input.id);
    if (!row) throw new Error(`insert of ${input.id} did not persist`);
    return toRecord(row);
  }

  countUnfinished(client: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE client = ? AND status IN ('queued', 'leased', 'running')`).get(client);
    return CountRowSchema.parse(row).n;
  }

  useNonce(input: { client: string; nonce: string; expiresAt: number; now: number }): boolean {
    return tx(this.db, () => {
      this.run("DELETE FROM nonces WHERE expires < ?", input.now);
      return this.run("INSERT OR IGNORE INTO nonces (client, nonce, expires) VALUES (?, ?, ?)", input.client, input.nonce, input.expiresAt) === 1;
    });
  }

  appendAudit(input: { client: string | null; method: string; ok: boolean; reason: string | null; jobId: string | null }): AuditRecord {
    return tx(this.db, () => {
      const row = this.db
        .prepare(`INSERT INTO audit (at, client, method, ok, reason, job_id) VALUES (?, ?, ?, ?, ?, ?) RETURNING *`)
        .get(this.iso(), input.client, input.method, input.ok ? 1 : 0, input.reason, input.jobId);
      const a = toAudit(AuditRowSchema.parse(row));
      this.append("audit", a.jobId, JSON.stringify({ at: a.at, client: a.client, method: a.method, ok: a.ok, reason: a.reason, jobId: a.jobId }), a.at);
      return a;
    });
  }

  readAudit(input: { limit?: number; client?: string }): readonly AuditRecord[] {
    const limit = Math.max(1, Math.trunc(input.limit ?? 100));
    const rows =
      input.client === undefined
        ? this.db.prepare(`SELECT * FROM audit ORDER BY seq DESC LIMIT ?`).all(limit)
        : this.db.prepare(`SELECT * FROM audit WHERE client = ? ORDER BY seq DESC LIMIT ?`).all(input.client, limit);
    return rows.map((row) => toAudit(AuditRowSchema.parse(row)));
  }

  getJob(id: JobId): JobRecord | null {
    const row = this.job(id);
    return row ? toRecord(row) : null;
  }

  listJobs(query: ListQuery): readonly JobRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.status && query.status.length > 0) {
      where.push(`status IN (${query.status.map(() => "?").join(", ")})`);
      params.push(...query.status);
    }
    if (query.requester !== undefined) {
      where.push(`json_extract(spec, '$.requester') = ?`);
      params.push(query.requester);
    }
    if (query.client !== undefined) {
      where.push(`client = ?`);
      params.push(query.client);
    }
    const sql =
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ` +
      `ORDER BY created_at DESC, rowid DESC LIMIT ?`;
    params.push(Math.max(1, Math.trunc(query.limit ?? 100)));
    return this.db
      .prepare(sql)
      .all(...params)
      .map((row) => toRecord(JobRowSchema.parse(row)));
  }

  leaseNext(input: LeaseQuery): Lease | null {
    return tx(this.db, () => {
      const paused = this.poolPauses()[input.pool];
      if (paused !== undefined && paused > input.now) return null;
      const counts = input.lanes === undefined ? {} : this.activeLaneCounts();
      const blockedLanes = Object.entries(input.lanes ?? {})
        .filter(([name, lane]) => !lane.enabled || (counts[name] ?? 0) >= lane.concurrency)
        .map(([name]) => name);
      const rows = this.db
        .prepare(
          `SELECT id, candidates, json_extract(spec, '$.lane') AS lane FROM jobs
           WHERE status = 'queued' AND cancel_requested = 0
             AND EXISTS (SELECT 1 FROM json_each(jobs.candidates) WHERE value = ?)
           ORDER BY priority ASC, created_at ASC, rowid ASC`,
        )
        .iterate(input.pool);
      let found: string | null = null;
      for (const raw of rows) {
        const row = CandidateRowSchema.parse(raw);
        if (isEligible({ candidates: row.candidates, lane: row.lane ?? undefined }, { pool: input.pool, blockedLanes, ...(input.available === undefined ? {} : { available: input.available }) })) {
          found = row.id;
          break;
        }
      }
      if (found === null) return null;
      const expires = input.now + input.ttlMs;
      this.run(
        `UPDATE jobs SET status = 'leased', pool = ?, phase = NULL, fence = fence + 1, attempt = attempt + 1,
           lease_owner = ?, node = ?, lease_expires = ?, runtime = NULL WHERE id = ?`,
        input.pool,
        input.owner,
        input.owner,
        expires,
        found,
      );
      this.recordJob(found);
      const updated = this.job(found);
      if (!updated) throw new Error(`leased job ${found} vanished`);
      return toLease(updated);
    });
  }

  spendSince(input: { pool: string; since: number }): number {
    const row = SumRowSchema.parse(
      this.db
        .prepare(
          `SELECT SUM(json_extract(result, '$.costUsd')) AS total FROM jobs
           WHERE pool = ? AND finished_at IS NOT NULL AND finished_at >= ?`,
        )
        .get(input.pool, isoAt(input.since)),
    );
    return row.total ?? 0;
  }

  activeLaneCounts(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    const rows = this.db
      .prepare(
        `SELECT json_extract(spec, '$.lane') AS lane, COUNT(*) AS n FROM jobs
         WHERE ${ACTIVE} AND json_extract(spec, '$.lane') IS NOT NULL GROUP BY lane`,
      )
      .all();
    for (const raw of rows) {
      const row = LaneCountRowSchema.parse(raw);
      out[row.lane] = row.n;
    }
    return out;
  }

  activePoolCounts(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const raw of this.db.prepare(`SELECT pool AS lane, COUNT(*) AS n FROM jobs WHERE ${ACTIVE} AND pool IS NOT NULL GROUP BY pool`).all()) {
      const row = LaneCountRowSchema.parse(raw);
      out[row.lane] = row.n;
    }
    return out;
  }

  poolPauses(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const raw of this.db.prepare("SELECT pool, paused_until FROM pool_state WHERE paused_until IS NOT NULL").all()) {
      const row = PauseRowSchema.parse(raw);
      out[row.pool] = row.paused_until;
    }
    return out;
  }

  setPoolPause(input: { pool: string; until: number | null }): void {
    tx(this.db, () => {
      this.projectPause(input.pool, input.until);
      this.append("pause", null, JSON.stringify({ pool: input.pool, until: input.until }));
    });
  }

  private projectPause(pool: string, until: number | null): void {
    this.run(
      `INSERT INTO pool_state (pool, paused_until) VALUES (?, ?)
       ON CONFLICT (pool) DO UPDATE SET paused_until = excluded.paused_until`,
      pool,
      until,
    );
  }

  pauseAndRequeue(input: { lease: Lease; pool: string; until: number | null }): void {
    let stale: StaleLeaseError | null = null;
    tx(this.db, () => {
      this.setPoolPause({ pool: input.pool, until: input.until });
      try {
        this.requeue({ lease: input.lease, refundAttempt: true });
      } catch (err) {
        if (!(err instanceof StaleLeaseError)) throw err;
        stale = err;
      }
    });
    if (stale !== null) throw stale;
  }

  renewLease(input: { lease: Lease; ttlMs: number; now: number }): Lease {
    const expiresAt = input.now + input.ttlMs;
    this.fenced(input.lease, "lease_expires = ?", expiresAt);
    return { ...input.lease, expiresAt };
  }

  setPhase(input: { lease: Lease; phase: Phase }): void {
    tx(this.db, () => {
      if (input.phase === "run") {
        this.fenced(input.lease, `phase = ?, status = 'running', started_at = COALESCE(started_at, ?)`, input.phase, this.iso());
      } else {
        this.fenced(input.lease, "phase = ?", input.phase);
      }
      this.recordJob(input.lease.jobId);
    });
  }

  finish(input: { lease: Lease; result: JobResult }): void {
    if (!isTerminal(input.result.status)) throw new Error(`finish needs a terminal status, got ${input.result.status}`);
    tx(this.db, () => {
      // Retried after a lost reply: the job is finished under this same fence, which nothing else
      // leaves behind (reclaim and requeue bump the fence), so there is nothing more to do.
      const row = this.job(input.lease.jobId);
      if (row && row.fence === input.lease.fence && row.lease_owner === null && isTerminal(row.status)) return;
      this.fenced(
        input.lease,
        `status = ?, phase = 'done', finished_at = ?, result = ?, lease_owner = NULL, lease_expires = NULL`,
        input.result.status,
        input.result.finishedAt,
        JSON.stringify(input.result),
      );
      this.recordJob(input.lease.jobId);
    });
  }

  requeue(input: { lease: Lease; refundAttempt?: boolean }): void {
    tx(this.db, () => {
      // Retried after a lost reply: the job is already back in the queue one fence later.
      // (A reclaim leaves the same state; either way the job is queued, which is what was asked.)
      const row = this.job(input.lease.jobId);
      if (row && row.fence === input.lease.fence + 1 && row.status === "queued") return;
      this.fenced(
        input.lease,
        `status = 'queued', phase = NULL, pool = NULL, fence = fence + 1, lease_owner = NULL, lease_expires = NULL,
         runtime = NULL, attempt = attempt - ?`,
        input.refundAttempt ? 1 : 0,
      );
      this.recordJob(input.lease.jobId);
    });
  }

  requestCancel(id: JobId): JobRecord | null {
    return tx(this.db, () => {
      const row = this.job(id);
      if (!row) return null;
      if (row.status === "queued") {
        const now = this.iso();
        const result: JobResult = {
          id,
          status: "cancelled",
          pool: null,
          exitCode: null,
          error: "cancelled before start",
          report: null,
          costUsd: null,
          numTurns: null,
          sessionId: null,
          permissionDenials: 0,
          flags: [],
          startedAt: null,
          finishedAt: now,
        };
        this.run(
          `UPDATE jobs SET status = 'cancelled', cancel_requested = 1, finished_at = ?, result = ? WHERE id = ?`,
          now,
          JSON.stringify(result),
          id,
        );
        this.recordJob(id);
      } else if (!isTerminal(row.status) && !row.cancel_requested) {
        this.run(`UPDATE jobs SET cancel_requested = 1 WHERE id = ?`, id);
        this.recordJob(id);
      }
      const updated = this.job(id);
      return updated ? toRecord(updated) : null;
    });
  }

  expiredLeases(now: number): readonly Lease[] {
    return this.db
      .prepare(`SELECT id, lease_owner, fence, lease_expires FROM jobs WHERE ${ACTIVE} AND lease_expires < ?`)
      .all(now)
      .map((row) => toLease(LeaseRowSchema.parse(row)));
  }

  activeLeases(owner: string): readonly (Lease & { readonly pool: string })[] {
    return this.db
      .prepare(`SELECT id, lease_owner, fence, lease_expires, pool FROM jobs WHERE ${ACTIVE} AND lease_owner = ? AND pool IS NOT NULL`)
      .all(owner)
      .map((raw) => {
        const row = PoolLeaseRowSchema.parse(raw);
        return { ...toLease(row), pool: row.pool };
      });
  }

  setRuntime(input: { lease: Lease; runtime: unknown }): void {
    this.fenced(input.lease, "runtime = ?", JSON.stringify(input.runtime ?? null));
  }

  getRuntime(id: JobId): unknown {
    return this.job(id)?.runtime ?? null;
  }

  forgetHandle(id: JobId): void {
    this.run(`UPDATE jobs SET runtime = json_set(runtime, '$.handle', NULL) WHERE id = ? AND runtime IS NOT NULL`, id);
  }

  unexitedRuntimes(): readonly { readonly jobId: JobId; readonly runtime: unknown }[] {
    return this.db
      .prepare(`SELECT id, runtime FROM jobs WHERE json_extract(runtime, '$.handle') IS NOT NULL AND json_extract(runtime, '$.exitCode') IS NULL`)
      .all()
      .map((raw) => {
        const row = JobRowSchema.pick({ id: true, runtime: true }).parse(raw);
        return { jobId: row.id, runtime: row.runtime };
      });
  }

  reclaimExpired(now: number): readonly Lease[] {
    return tx(this.db, () => {
      const expired = this.expiredLeases(now);
      for (const lease of expired) {
        const row = this.job(lease.jobId);
        if (row?.cancel_requested) {
          const result: JobResult = {
            id: lease.jobId,
            status: "cancelled",
            pool: row.pool,
            exitCode: null,
            error: "lease expired after cancel was requested",
            report: null,
            costUsd: null,
            numTurns: null,
            sessionId: null,
            permissionDenials: 0,
            flags: ["lease-expired"],
            startedAt: row.started_at,
            finishedAt: isoAt(now),
          };
          this.fenced(
            lease,
            `status = 'cancelled', phase = 'done', fence = fence + 1, finished_at = ?, result = ?,
             lease_owner = NULL, lease_expires = NULL`,
            result.finishedAt,
            JSON.stringify(result),
          );
          this.recordJob(lease.jobId);
        } else {
          this.requeue({ lease });
        }
      }
      return expired;
    });
  }

  appendEvent(input: { jobId: JobId; type: string; data: unknown }): StoredEvent {
    return tx(this.db, () => {
      // One timestamp for the event and its history row, so replicas show the same time.
      const e = this.projectEvent(input.jobId, this.iso(), input.type, input.data);
      this.append("event", e.jobId, JSON.stringify({ type: e.type, data: e.data }), e.at);
      return e;
    });
  }

  private projectEvent(jobId: string, at: string, type: string, data: unknown): StoredEvent {
    const row = this.db
      .prepare(`INSERT INTO events (job_id, at, type, data) VALUES (?, ?, ?, ?) RETURNING *`)
      .get(jobId, at, type, JSON.stringify(data ?? null));
    return toEvent(EventRowSchema.parse(row));
  }

  readHistory(input: { origin?: string; afterSeq?: number; limit?: number }): readonly HistoryRow[] {
    const limit = Math.max(1, Math.trunc(input.limit ?? 1000));
    const rows =
      input.origin === undefined
        ? this.db.prepare("SELECT * FROM history WHERE seq > ? ORDER BY origin, seq LIMIT ?").all(input.afterSeq ?? 0, limit)
        : this.db.prepare("SELECT * FROM history WHERE origin = ? AND seq > ? ORDER BY seq LIMIT ?").all(input.origin, input.afterSeq ?? 0, limit);
    return rows.map((raw) => {
      const r = HistoryRowSchema.parse(raw);
      return { origin: r.origin, seq: r.seq, at: r.at, kind: r.kind, jobId: r.job_id, data: r.data };
    });
  }

  historyVector(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const raw of this.db.prepare("SELECT origin, MAX(seq) AS seq FROM history GROUP BY origin").all()) {
      const r = VectorRowSchema.parse(raw);
      out[r.origin] = r.seq;
    }
    return out;
  }

  historyAfter(vector: Readonly<Record<string, number>>, limit = 1000): readonly HistoryRow[] {
    const max = Math.max(1, Math.trunc(limit));
    const out: HistoryRow[] = [];
    for (const origin of Object.keys(this.historyVector()).sort()) {
      out.push(...this.readHistory({ origin, afterSeq: vector[origin] ?? 0, limit: max }));
    }
    return out;
  }

  applyHistory(rows: readonly HistoryRow[]): number {
    return tx(this.db, () => {
      const held: Record<string, number> = { ...this.historyVector() };
      let added = 0;
      // Several passes, so an event can follow its job row from another origin in the same batch.
      const pending = [...rows].sort((a, b) => (a.origin === b.origin ? a.seq - b.seq : a.origin < b.origin ? -1 : 1));
      for (let progress = true; progress && pending.length > 0; ) {
        progress = false;
        // Origins halted in this pass by an event whose job isn't held yet.
        const stopped = new Set<string>();
        for (let i = 0; i < pending.length; ) {
          const row = pending[i];
          if (row === undefined) break;
          const next = (held[row.origin] ?? 0) + 1;
          if (row.origin === this.origin || row.seq < next) {
            pending.splice(i, 1);
            continue;
          }
          if (stopped.has(row.origin) || row.seq > next) {
            i++;
            continue;
          }
          if (row.kind === "event" && row.jobId !== null && this.job(row.jobId) === undefined) {
            stopped.add(row.origin);
            i++;
            continue;
          }
          this.run(
            "INSERT INTO history (origin, seq, at, kind, job_id, data) VALUES (?, ?, ?, ?, ?, ?)",
            row.origin,
            row.seq,
            row.at,
            row.kind,
            row.jobId,
            JSON.stringify(row.data ?? null),
          );
          this.project(row);
          held[row.origin] = row.seq;
          pending.splice(i, 1);
          added++;
          progress = true;
        }
      }
      return added;
    });
  }

  /** Applies one history row to its table. */
  private project(row: HistoryRow): void {
    switch (row.kind) {
      case "job": {
        const j = JobStateSchema.parse(row.data);
        this.run(
          `INSERT INTO jobs (id, spec, status, phase, candidates, pool, priority, attempt, fence, lease_owner,
             cancel_requested, created_at, started_at, finished_at, result, client, node)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET spec = excluded.spec, status = excluded.status, phase = excluded.phase,
             candidates = excluded.candidates, pool = excluded.pool, priority = excluded.priority,
             attempt = excluded.attempt, fence = excluded.fence, lease_owner = excluded.lease_owner,
             cancel_requested = excluded.cancel_requested, created_at = excluded.created_at,
             started_at = excluded.started_at, finished_at = excluded.finished_at, result = excluded.result,
             client = excluded.client, node = excluded.node`,
          j.id,
          JSON.stringify(j.spec),
          j.status,
          j.phase,
          JSON.stringify(j.candidates),
          j.pool,
          j.priority,
          j.attempt,
          j.fence,
          j.lease_owner,
          j.cancel_requested,
          j.created_at,
          j.started_at,
          j.finished_at,
          j.result === null ? null : JSON.stringify(j.result),
          j.client,
          j.node,
        );
        return;
      }
      case "pause": {
        const p = PauseStateSchema.parse(row.data);
        this.projectPause(p.pool, p.until);
        return;
      }
      case "event": {
        if (row.jobId === null) throw new Error(`event row ${row.origin}/${row.seq} has no job`);
        const e = EventStateSchema.parse(row.data);
        this.projectEvent(row.jobId, row.at, e.type, e.data);
        return;
      }
      case "agent": {
        const a = AgentStateSchema.parse(row.data);
        this.run(
          `INSERT INTO agents (id, client, session_id, node, created_at, last_seen, retired_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET client = excluded.client, session_id = excluded.session_id, node = excluded.node,
             last_seen = MAX(last_seen, excluded.last_seen), retired_at = COALESCE(excluded.retired_at, retired_at)`,
          a.id, a.client, a.session_id, a.node, a.created_at, a.last_seen, a.retired_at,
        );
        return;
      }
      case "alias": {
        const a = AliasStateSchema.parse(row.data);
        this.run(
          `INSERT INTO aliases (alias, agent_id, is_primary, since, released_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (alias) DO UPDATE SET agent_id = excluded.agent_id, is_primary = excluded.is_primary,
             since = excluded.since, released_at = excluded.released_at`,
          a.alias, a.agent_id, a.is_primary, a.since, a.released_at,
        );
        return;
      }
      case "message": {
        const m = MessageStateSchema.parse(row.data);
        this.run(
          `INSERT INTO messages (id, at, from_client, from_agent, from_alias, to_agent, to_alias, body, reply_to, status,
             deliveries, delivered_at, acked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET
             status = CASE WHEN ${STATUS_RANK_SQL("excluded.status")} > ${STATUS_RANK_SQL("status")} THEN excluded.status ELSE status END,
             deliveries = MAX(deliveries, excluded.deliveries),
             delivered_at = COALESCE(delivered_at, excluded.delivered_at),
             acked_at = COALESCE(acked_at, excluded.acked_at)`,
          m.id, m.at, m.from_client, m.from_agent, m.from_alias, m.to_agent, m.to_alias, m.body, m.reply_to, m.status,
          m.deliveries, m.delivered_at, m.acked_at,
        );
        return;
      }
      case "audit": {
        const a = AuditStateSchema.parse(row.data);
        this.run(
          "INSERT INTO audit (at, client, method, ok, reason, job_id) VALUES (?, ?, ?, ?, ?, ?)",
          a.at,
          a.client,
          a.method,
          a.ok ? 1 : 0,
          a.reason,
          a.jobId,
        );
        return;
      }
    }
  }

  // ---- agent messaging ----

  private recordAgent(id: string): void {
    const row = z.object({ state: z.string() }).parse(this.db.prepare(`SELECT ${AGENT_STATE_SQL} AS state FROM agents WHERE id = ?`).get(id));
    this.append("agent", null, row.state);
  }

  private recordAlias(alias: string): void {
    const row = z.object({ state: z.string() }).parse(this.db.prepare(`SELECT ${ALIAS_STATE_SQL} AS state FROM aliases WHERE alias = ?`).get(alias));
    this.append("alias", null, row.state);
  }

  private recordMessage(id: string): void {
    const row = z.object({ state: z.string() }).parse(this.db.prepare(`SELECT ${MESSAGE_STATE_SQL} AS state FROM messages WHERE id = ?`).get(id));
    this.append("message", null, row.state);
  }

  private agentFromRow(raw: unknown): AgentRecord {
    const row = AgentRowSchema.parse(raw);
    const aliases = this.db
      .prepare("SELECT * FROM aliases WHERE agent_id = ? AND released_at IS NULL ORDER BY is_primary DESC, since ASC, alias ASC")
      .all(row.id)
      .map((r) => toAlias(AliasRowSchema.parse(r)));
    const primary = aliases.find((a) => a.primary)?.alias ?? null;
    return {
      id: row.id,
      client: row.client,
      sessionId: row.session_id,
      node: row.node,
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      retiredAt: row.retired_at,
      primary,
      aliases: aliases.map((a) => a.alias),
    };
  }

  agentBySession(sessionId: string): AgentRecord | null {
    const raw = this.db.prepare("SELECT * FROM agents WHERE session_id = ?").get(sessionId);
    return raw === undefined ? null : this.agentFromRow(raw);
  }

  getAgent(id: AgentId): AgentRecord | null {
    const raw = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
    return raw === undefined ? null : this.agentFromRow(raw);
  }

  createAgent(input: { client: string; sessionId: string | null; node: string }): AgentRecord {
    return tx(this.db, () => {
      const id = newAgentId();
      const at = this.iso();
      this.run(
        "INSERT INTO agents (id, client, session_id, node, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?)",
        id, input.client, input.sessionId, input.node, at, at,
      );
      this.recordAgent(id);
      const agent = this.getAgent(id);
      if (!agent) throw new Error(`agent ${id} vanished`);
      return agent;
    });
  }

  touchAgent(id: AgentId): void {
    tx(this.db, () => {
      if (this.run("UPDATE agents SET last_seen = ? WHERE id = ?", this.iso(), id) > 0) this.recordAgent(id);
    });
  }

  setAgentSession(input: { id: AgentId; sessionId: string }): void {
    tx(this.db, () => {
      if (this.run("UPDATE agents SET session_id = ?, last_seen = ? WHERE id = ?", input.sessionId, this.iso(), input.id) > 0) this.recordAgent(input.id);
    });
  }

  listAgents(query: { client?: string } = {}): readonly AgentRecord[] {
    const rows =
      query.client === undefined
        ? this.db.prepare("SELECT * FROM agents WHERE retired_at IS NULL ORDER BY created_at, id").all()
        : this.db.prepare("SELECT * FROM agents WHERE retired_at IS NULL AND client = ? ORDER BY created_at, id").all(query.client);
    return rows.map((r) => this.agentFromRow(r));
  }

  aliasInfo(alias: string): AliasRecord | null {
    const raw = this.db.prepare("SELECT * FROM aliases WHERE alias = ?").get(alias);
    return raw === undefined ? null : toAlias(AliasRowSchema.parse(raw));
  }

  bindAlias(input: { alias: string; agentId: AgentId; primary: boolean; reserveMs: number }): AliasRecord {
    return tx(this.db, () => {
      const existing = this.aliasInfo(input.alias);
      if (existing && existing.agentId !== input.agentId) {
        const reservedUntil = existing.releasedAt === null ? Infinity : Date.parse(existing.releasedAt) + input.reserveMs;
        if (this.now() < reservedUntil) throw new AliasTakenError(input.alias, existing.agentId);
      }
      if (input.primary) {
        const demoted = this.db
          .prepare("SELECT alias FROM aliases WHERE agent_id = ? AND is_primary = 1 AND alias <> ?")
          .all(input.agentId, input.alias)
          .map((r) => z.object({ alias: z.string() }).parse(r).alias);
        for (const alias of demoted) {
          this.run("UPDATE aliases SET is_primary = 0 WHERE alias = ?", alias);
          this.recordAlias(alias);
        }
      }
      const keep = existing !== null && existing.agentId === input.agentId && existing.releasedAt === null;
      // A plain bind of an alias the agent already holds keeps it primary when it is the only one.
      const primary = input.primary || (keep && existing.primary);
      this.run(
        `INSERT INTO aliases (alias, agent_id, is_primary, since, released_at) VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT (alias) DO UPDATE SET agent_id = excluded.agent_id, is_primary = excluded.is_primary,
           since = CASE WHEN ? THEN since ELSE excluded.since END, released_at = NULL`,
        input.alias, input.agentId, primary ? 1 : 0, this.iso(), keep ? 1 : 0,
      );
      // An agent always has a primary while it holds any alias.
      const hasPrimary = this.db.prepare("SELECT 1 FROM aliases WHERE agent_id = ? AND is_primary = 1 AND released_at IS NULL").get(input.agentId);
      if (hasPrimary === undefined) this.run("UPDATE aliases SET is_primary = 1 WHERE alias = ?", input.alias);
      this.recordAlias(input.alias);
      const bound = this.aliasInfo(input.alias);
      if (!bound) throw new Error(`alias ${input.alias} vanished`);
      return bound;
    });
  }

  releaseAlias(input: { alias: string; agentId: AgentId }): boolean {
    return tx(this.db, () => {
      const existing = this.aliasInfo(input.alias);
      if (!existing || existing.agentId !== input.agentId || existing.releasedAt !== null) return false;
      this.run("UPDATE aliases SET released_at = ?, is_primary = 0 WHERE alias = ?", this.iso(), input.alias);
      this.recordAlias(input.alias);
      if (existing.primary) {
        const next = this.db
          .prepare("SELECT alias FROM aliases WHERE agent_id = ? AND released_at IS NULL ORDER BY since ASC, alias ASC LIMIT 1")
          .get(input.agentId);
        if (next !== undefined) {
          const alias = z.object({ alias: z.string() }).parse(next).alias;
          this.run("UPDATE aliases SET is_primary = 1 WHERE alias = ?", alias);
          this.recordAlias(alias);
        }
      }
      return true;
    });
  }

  insertMessage(input: {
    id: MessageId;
    fromClient: string | null;
    fromAgent: AgentId | null;
    fromAlias: string | null;
    toAgent: AgentId;
    toAlias: string;
    body: string;
    replyTo: string | null;
  }): MessageRecord {
    return tx(this.db, () => {
      this.run(
        `INSERT INTO messages (id, at, from_client, from_agent, from_alias, to_agent, to_alias, body, reply_to, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        input.id, this.iso(), input.fromClient, input.fromAgent, input.fromAlias, input.toAgent, input.toAlias, input.body, input.replyTo,
      );
      this.recordMessage(input.id);
      const rec = this.getMessage(input.id);
      if (!rec) throw new Error(`message ${input.id} vanished`);
      return rec;
    });
  }

  getMessage(id: MessageId): MessageRecord | null {
    const raw = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id);
    return raw === undefined ? null : toMessage(MessageRowSchema.parse(raw));
  }

  /** Applies `sql` (with `?` = now, then id) to one message and records it, unless nothing changed. */
  private updateMessage(id: MessageId, sql: string): MessageRecord | null {
    return tx(this.db, () => {
      if (this.run(sql, this.iso(), id) > 0) this.recordMessage(id);
      return this.getMessage(id);
    });
  }

  markDelivered(id: MessageId): MessageRecord | null {
    return this.updateMessage(
      id,
      `UPDATE messages SET deliveries = deliveries + 1, status = CASE WHEN status = 'pending' THEN 'delivered' ELSE status END,
         delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status IN ('pending', 'delivered')`,
    );
  }

  ackMessage(id: MessageId): MessageRecord | null {
    return this.updateMessage(id, "UPDATE messages SET status = 'acked', acked_at = ? WHERE id = ? AND status <> 'acked'");
  }

  markUndeliverable(id: MessageId): MessageRecord | null {
    return this.updateMessage(
      id,
      "UPDATE messages SET status = 'undeliverable', delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status IN ('pending', 'delivered')",
    );
  }

  unacked(agentId: AgentId): readonly MessageRecord[] {
    return this.db
      .prepare("SELECT * FROM messages WHERE to_agent = ? AND status IN ('pending', 'delivered') ORDER BY at ASC, rowid ASC")
      .all(agentId)
      .map((r) => toMessage(MessageRowSchema.parse(r)));
  }

  listMessages(query: MessageQuery): readonly MessageRecord[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (query.toAgent !== undefined) {
      where.push("to_agent = ?");
      params.push(query.toAgent);
    }
    if (query.fromClient !== undefined) {
      where.push("from_client = ?");
      params.push(query.fromClient);
    }
    if (query.fromAgent !== undefined) {
      where.push("from_agent = ?");
      params.push(query.fromAgent);
    }
    if (query.status !== undefined && query.status.length > 0) {
      where.push(`status IN (${query.status.map(() => "?").join(", ")})`);
      params.push(...query.status);
    }
    const sql = `SELECT * FROM messages ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`;
    params.push(Math.max(1, Math.trunc(query.limit ?? 50)));
    return this.db
      .prepare(sql)
      .all(...params)
      .map((r) => toMessage(MessageRowSchema.parse(r)));
  }

  readEvents(input: { jobId: JobId; afterSeq?: number; limit?: number }): readonly StoredEvent[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .all(input.jobId, input.afterSeq ?? 0, Math.max(1, Math.trunc(input.limit ?? 1000)))
      .map((row) => toEvent(EventRowSchema.parse(row)));
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }
}
