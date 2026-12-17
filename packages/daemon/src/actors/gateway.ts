import { createActor, type ActorRef, type ActorRefFrom } from "libeam";
import { z } from "zod";
import { JOB_STATUSES, JobIdSchema, JobSpecSchema, isTerminal, newJobId, poolKey, poolNode, type ClientVerb, type JobId } from "@cue/core";
import { route } from "@cue/router";
import type { AuditRecord, JobRecord, StoredEvent } from "@cue/store";
import { AuthError, canSee, clientName, createAuthenticator, GatewayError, type Caller } from "../auth.js";
import { errorMessage, jobPaths, lastLines, type Runtime } from "../runtime.js";
import type { JobRecordView } from "../types.js";
import { nodeActor } from "./cluster.js";
import { LeaseUnavailableError } from "./leases.js";
import type { Scheduler, SchedulerStats, WaitReason } from "./scheduler.js";
import { AckInputSchema, InboxQuerySchema, SendInputSchema, type MessagingService, type Principal } from "../messaging/service.js";

export { GatewayError } from "../auth.js";

const ListQuerySchema = z.object({
  limit: z.number().int().positive().max(1000).optional(),
  status: z.array(z.enum(JOB_STATUSES)).optional(),
  requester: z.string().min(1).optional(),
});

const LogsQuerySchema = z.object({ id: JobIdSchema, lines: z.number().int().positive().max(100_000).optional() });
const EventsQuerySchema = z.object({ id: JobIdSchema, afterSeq: z.number().int().min(0).optional() });
const SentQuerySchema = z.object({ limit: z.number().int().positive().max(1000).optional() });
const AuditQuerySchema = z.object({ limit: z.number().int().positive().max(10_000).optional(), client: z.string().min(1).optional() });

function parse<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new GatewayError(`invalid ${what}: ${z.prettifyError(r.error)}`);
  return r.data;
}

export interface SubmitReply {
  readonly id: JobId;
  readonly rule: string;
  readonly candidates: readonly string[];
}

export interface CancelReply {
  readonly id: JobId;
  /** True when the job was cancelled now or will be stopped by its runner. */
  readonly accepted: boolean;
  readonly status: JobRecord["status"];
}

/** Verbs whose successful calls are audited; reads are audited only when rejected. */
const AUDITED: ReadonlySet<ClientVerb> = new Set(["submit", "cancel", "send"]);

/**
 * The cluster-facing API, registered as `cue.gateway`. Every call (except
 * `ping`) carries a request `{ auth, args }`: when `clients` are configured the
 * signature, timestamp, nonce and verb are checked before anything else, and
 * mutations plus every rejection are written to the audit log. Validates and
 * routes submissions, writes them to the store and pokes the scheduler. All
 * replies are plain JSON so they cross node boundaries unchanged.
 */
export const Gateway = createActor((_ctx, self, rt: Runtime, scheduler: ActorRefFrom<typeof Scheduler>) => {
  const auth = createAuthenticator(rt.config, rt.store);
  const callTimeoutMs = Math.min(rt.config.cluster?.leaseTimeoutMs ?? 5000, 5000);

  /** Node running `pool`, or null when no configured pool has that key. */
  function nodeOf(pool: string): string | null {
    const cfg = rt.config.pools.find((p) => poolKey(p) === pool);
    return cfg === undefined ? null : poolNode(rt.config, cfg);
  }

  /** Another daemon's actor by name; null when that node isn't in the cluster now. */
  async function onNode(node: string, name: string): Promise<ActorRef | null> {
    if (!rt.peers.others().includes(node)) return null;
    return rt.peers.lookup(name);
  }

  /** Lease changes go to the hub: report it plainly when it can't be reached. */
  async function viaHub<T>(what: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LeaseUnavailableError) throw new GatewayError(`${what} needs the hub (${rt.hub}), which is unreachable; try again later (${err.message})`);
      throw err;
    }
  }

  /** Wakes the scheduler of every node that runs one of `pools`. */
  async function pokeSchedulers(pools: readonly string[]): Promise<void> {
    const nodes = new Set(pools.map(nodeOf).filter((n): n is string => n !== null));
    for (const node of nodes) {
      if (node === rt.owner) scheduler.cast("poke");
      else (await onNode(node, nodeActor.scheduler(node)).catch(() => null))?.cast({ method: "poke", args: [] });
    }
  }

  function audit(caller: string | null, method: ClientVerb, ok: boolean, reason: string | null, jobId: string | null): void {
    try {
      rt.store.appendAudit({ client: caller, method, ok, reason, jobId });
    } catch {
      // Auditing must not turn a served call into a failure.
    }
  }

  /** Authenticates, runs the handler and audits the outcome. */
  async function serve<T>(method: ClientVerb, request: unknown, handler: (caller: Caller, args: readonly unknown[]) => T | Promise<T>, jobOf?: (reply: T, args: readonly unknown[]) => string | null): Promise<T> {
    let caller: Caller;
    let args: readonly unknown[];
    try {
      ({ caller, args } = auth.authenticate(method, request, rt.now()));
    } catch (err) {
      audit(err instanceof AuthError ? err.claimedClient : null, method, false, errorMessage(err), null);
      throw err;
    }
    try {
      const reply = await handler(caller, args);
      if (AUDITED.has(method)) audit(clientName(caller), method, true, null, jobOf?.(reply, args) ?? null);
      return reply;
    } catch (err) {
      const jobId = typeof args[0] === "string" ? args[0] : null;
      audit(clientName(caller), method, false, err instanceof GatewayError ? err.message : `internal error: ${errorMessage(err)}`, jobId);
      throw err;
    }
  }

  /** A job the caller may see; others are reported as missing so their ids don't leak. */
  function visibleJob(caller: Caller, id: JobId): JobRecord {
    const rec = rt.store.getJob(id);
    if (!rec || !canSee(caller, rec.client)) throw new GatewayError(`no such job: ${id}`);
    return rec;
  }

  async function submit(caller: Caller, input: unknown): Promise<SubmitReply> {
    const spec = parse(JobSpecSchema, input, "job spec");
    const limits = rt.config.limits;
    const client = caller.kind === "client" ? caller.config : null;
    const lane = spec.lane ?? client?.defaultLane;
    if (client?.lanes !== undefined && (lane === undefined || !client.lanes.includes(lane))) {
      throw new GatewayError(lane === undefined ? `client must submit to one of its lanes: ${client.lanes.join(", ")}` : `lane ${lane} is not allowed for this client`);
    }
    if (caller.kind === "client" && caller.config.maxActive !== undefined) {
      const active = rt.store.countUnfinished(caller.name);
      if (active >= caller.config.maxActive) throw new GatewayError(`client ${caller.name} already has ${active} unfinished jobs (limit ${caller.config.maxActive})`);
    }
    const maxMinutes = Math.min(spec.maxMinutes ?? limits.defaultMaxMinutes, limits.maxMaxMinutes, client?.maxMinutes ?? Infinity);
    const normalised = { ...spec, maxMinutes, ...(lane === undefined ? {} : { lane }) };
    const decision = route(normalised, rt.config, { client: clientName(caller), ...(client?.pools === undefined ? {} : { allow: client.pools }) });
    if (decision.candidates.length === 0) {
      throw new GatewayError(
        spec.harness === undefined ? "no enabled pool can run this job" : `no enabled pool matches harness "${spec.harness}"`,
      );
    }
    const id = newJobId();
    await viaHub("submit", () => rt.leases.insertJob({ id, spec: normalised, candidates: decision.candidates, client: clientName(caller) }));
    rt.store.appendEvent({
      jobId: id,
      type: "submitted",
      data: { client: clientName(caller), requester: spec.requester, rule: decision.rule, candidates: decision.candidates },
    });
    await pokeSchedulers(decision.candidates);
    return { id, rule: decision.rule, candidates: decision.candidates };
  }

  async function status(caller: Caller, input: unknown): Promise<JobRecordView | null> {
    const rec = rt.store.getJob(parse(JobIdSchema, input, "job id"));
    if (!rec || !canSee(caller, rec.client)) return null;
    if (rec.status !== "queued") return rec;
    return { ...rec, waiting: await waitReasons(rec) };
  }

  /** Lane reasons from the local history, pool reasons from the node that runs each candidate. */
  async function waitReasons(job: JobRecord): Promise<WaitReason[]> {
    const reasons: WaitReason[] = [];
    const laneName = job.spec.lane;
    const lane = laneName === undefined ? undefined : rt.config.lanes[laneName];
    if (laneName !== undefined && lane !== undefined) {
      if (!lane.enabled) reasons.push({ kind: "lane", lane: laneName, blocker: "disabled" });
      else if ((rt.store.activeLaneCounts()[laneName] ?? 0) >= lane.concurrency) reasons.push({ kind: "lane", lane: laneName, blocker: "full" });
    }
    const asked = new Map<string, readonly WaitReason[] | null>();
    for (const pool of job.candidates) {
      const node = nodeOf(pool);
      if (node === null) {
        reasons.push({ kind: "unknown-pool", pool });
        continue;
      }
      if (!asked.has(node)) asked.set(node, await poolReasonsOn(node, job));
      const answer = asked.get(node);
      if (answer === null || answer === undefined) reasons.push({ kind: "node-unreachable", pool, node });
      else reasons.push(...answer.filter((r) => "pool" in r && r.pool === pool));
    }
    return reasons;
  }

  async function poolReasonsOn(node: string, job: JobRecord): Promise<readonly WaitReason[] | null> {
    if (node === rt.owner) return scheduler.call("poolReasons", job);
    try {
      const ref = await onNode(node, nodeActor.scheduler(node));
      if (ref === null) return null;
      const reply: WaitReason[] = await ref.call({ method: "poolReasons", args: [job] }, callTimeoutMs);
      return reply;
    } catch {
      return null;
    }
  }

  /** Every node's scheduler stats, merged; nodes that don't answer are listed in `unreachable`. */
  async function clusterStats(): Promise<SchedulerStats> {
    const own = await scheduler.call("stats");
    const nodes = [...new Set(rt.config.pools.map((p) => poolNode(rt.config, p)))].filter((n) => n !== rt.owner);
    const running: Record<string, readonly string[]> = { ...own.running };
    const paused: Record<string, number | null> = { ...own.paused };
    const budgets = { ...own.budgets };
    const unreachable: string[] = [];
    for (const node of nodes) {
      try {
        const ref = await onNode(node, nodeActor.scheduler(node));
        if (ref === null) throw new Error("unreachable");
        const other: SchedulerStats = await ref.call({ method: "stats", args: [] }, callTimeoutMs);
        Object.assign(running, other.running);
        Object.assign(paused, other.paused);
        Object.assign(budgets, other.budgets);
      } catch {
        unreachable.push(node);
      }
    }
    return { ...own, running, paused, budgets, ...(unreachable.length === 0 ? {} : { unreachable }) };
  }

  function list(caller: Caller, input: unknown): readonly JobRecord[] {
    const q = parse(ListQuerySchema, input ?? {}, "list query");
    const own = caller.kind === "client" && caller.config.scope === "own";
    return rt.store.listJobs({
      ...(q.limit === undefined ? {} : { limit: q.limit }),
      ...(q.status === undefined ? {} : { status: q.status }),
      ...(q.requester === undefined ? {} : { requester: q.requester }),
      ...(own ? { client: caller.name } : {}),
    });
  }

  async function cancel(caller: Caller, input: unknown): Promise<CancelReply> {
    const jobId = parse(JobIdSchema, input, "job id");
    const before = visibleJob(caller, jobId);
    const after = (await viaHub("cancel", () => rt.leases.requestCancel(jobId))) ?? before;
    const accepted = !isTerminal(before.status);
    if (accepted) rt.store.appendEvent({ jobId, type: "cancel-requested", data: { client: clientName(caller) } });
    return { id: jobId, accepted, status: after.status };
  }

  /** The job's output, read on the node that ran it. */
  async function logs(caller: Caller, input: unknown): Promise<string[]> {
    const q = parse(LogsQuerySchema, input, "logs query");
    const rec = visibleJob(caller, q.id);
    const lines = q.lines ?? 100;
    if (rec.node === null || rec.node === rt.owner) return lastLines(jobPaths(rt.config.dataDir, q.id).stdout, lines);
    const ref = await onNode(rec.node, nodeActor.files(rec.node)).catch(() => null);
    if (ref === null) throw new GatewayError(`job ${q.id} ran on node ${rec.node}, which is unreachable`);
    try {
      const out: string[] = await ref.call({ method: "tail", args: [q.id, lines] }, callTimeoutMs);
      return out;
    } catch (err) {
      throw new GatewayError(`job ${q.id} ran on node ${rec.node}, which did not answer: ${errorMessage(err)}`);
    }
  }

  function events(caller: Caller, input: unknown): readonly StoredEvent[] {
    const q = parse(EventsQuerySchema, input, "events query");
    visibleJob(caller, q.id);
    return rt.store.readEvents({ jobId: q.id, ...(q.afterSeq === undefined ? {} : { afterSeq: q.afterSeq }) });
  }

  function readAudit(caller: Caller, input: unknown): readonly AuditRecord[] {
    const q = parse(AuditQuerySchema, input ?? {}, "audit query");
    // A client with scope `own` only reads its own audit trail.
    const client = caller.kind === "client" && caller.config.scope === "own" ? caller.name : q.client;
    return rt.store.readAudit({ ...(q.limit === undefined ? {} : { limit: q.limit }), ...(client === undefined ? {} : { client }) });
  }

  // ---- agent messaging, for remote clients (local sessions use the agent socket) ----

  function messagingOn(): MessagingService {
    if (rt.messaging === null) throw new GatewayError("agent messaging is off on this node");
    return rt.messaging;
  }

  const remote = (caller: Caller): Principal => ({ caller, client: clientName(caller) });

  function messagingSend(caller: Caller, input: unknown): unknown {
    const op = parse(z.object({ op: z.enum(["send", "agents"]) }).passthrough(), input, "send request");
    if (op.op === "agents") return messagingOn().agents(remote(caller));
    return messagingOn().send(remote(caller), parse(SendInputSchema, input, "message"));
  }

  function messagingReceive(caller: Caller, input: unknown): unknown {
    const op = parse(z.object({ op: z.enum(["inbox", "ack"]), agent: z.string().min(1) }).passthrough(), input, "receive request");
    if (op.op === "inbox") return messagingOn().inbox(remote(caller), parse(InboxQuerySchema, input, "inbox query"));
    return messagingOn().ack(remote(caller), parse(AckInputSchema, input, "ack request"));
  }

  return self
    .onCall("ping", () => "pong" as const)
    .onCall("submit", (req: unknown) => serve("submit", req, (c, a) => submit(c, a[0]), (reply) => reply.id))
    .onCall("status", (req: unknown) => serve("status", req, (c, a) => status(c, a[0])))
    .onCall("list", (req: unknown) => serve("list", req, (c, a) => list(c, a[0])))
    .onCall("cancel", (req: unknown) => serve("cancel", req, (c, a) => cancel(c, a[0]), (reply) => reply.id))
    .onCall("logs", (req: unknown) => serve("logs", req, (c, a) => logs(c, a[0])))
    .onCall("events", (req: unknown) => serve("events", req, (c, a) => events(c, a[0])))
    .onCall("stats", (req: unknown) => serve("stats", req, () => clusterStats()))
    .onCall("audit", (req: unknown) => serve("audit", req, (c, a) => readAudit(c, a[0])))
    .onCall("send", (req: unknown) => serve("send", req, (c, a) => messagingSend(c, a[0])))
    .onCall("receive", (req: unknown) => serve("receive", req, (c, a) => messagingReceive(c, a[0])))
    .onCall("sent", (req: unknown) => serve("sent", req, (c, a) => messagingOn().sent(remote(c), parse(SentQuerySchema, a[0] ?? {}, "sent query"))));
});
