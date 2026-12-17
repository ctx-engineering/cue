import { createActor, type ActorRef } from "libeam";
import { budgetWindowStart, EMPTY_QUOTA, overBudget, recordRateLimit, recordStart, startBlocker, type QuotaState } from "@cue/router";
import { poolKey, poolNode, type JobId } from "@cue/core";
import type { JobRecord, Lease } from "@cue/store";
import { z } from "zod";
import { errorMessage, jobPaths, type Runtime } from "../runtime.js";
import { JobActor } from "./job.js";
import { LeaseUnavailableError } from "./leases.js";

const HandleSchema = z.object({ handle: z.object({ pgid: z.number(), unit: z.string().nullable() }) });

interface Running {
  readonly pool: string;
  readonly ref: ActorRef;
}

/** Why a pool can't start a job right now. */
export type PoolBlocker = "disabled" | "full" | "paused" | "rate" | "over-budget";

/** One reason a queued job is still waiting. */
export type WaitReason =
  | { readonly kind: "pool"; readonly pool: string; readonly blocker: PoolBlocker; readonly until: number | null }
  | { readonly kind: "unknown-pool"; readonly pool: string }
  /** The pool's node did not answer. */
  | { readonly kind: "node-unreachable"; readonly pool: string; readonly node: string }
  | { readonly kind: "lane"; readonly lane: string; readonly blocker: "disabled" | "full" }
  /** A candidate pool is free but other jobs are ahead in the queue (or the next tick hasn't run). */
  | { readonly kind: "queue"; readonly pool: string };

export interface SchedulerStats {
  readonly running: Readonly<Record<string, readonly string[]>>;
  /** Rate-limit pauses (epoch ms), including ones that already ended. */
  readonly paused: Readonly<Record<string, number | null>>;
  /** Spend in the current window for pools with a budget. */
  readonly budgets: Readonly<Record<string, { readonly spentUsd: number; readonly limitUsd: number; readonly exceeded: boolean }>>;
  /** Leased or running jobs per lane, with each configured lane's cap. */
  readonly lanes: Readonly<Record<string, { readonly active: number; readonly concurrency: number | null; readonly enabled: boolean }>>;
  /** Nodes running pools whose stats are missing because they did not answer (cluster only). */
  readonly unreachable?: readonly string[];
}

/**
 * Pulls queued jobs from the store into per-pool JobActors. Concurrency,
 * quota, rate-limit pauses, spend budgets and lane caps are enforced here; the
 * store's lease is the source of truth, so a JobActor that dies is recovered
 * when its lease expires.
 *
 * Routing preference: a job only goes to a later candidate pool while every
 * pool it prefers is unavailable (full, paused, over budget or disabled).
 *
 * Plays the QueueProducer and QuotaActor roles from the original design: the
 * store is polled on every tick and on `poke`, rather than through GenStage
 * demand, because the queue lives in SQLite.
 */
export const Scheduler = createActor((ctx, self, rt: Runtime) => {
  const running = new Map<JobId, Running>();
  const quotas = new Map<string, QuotaState>();
  // Pauses survive restarts; pools no longer configured are ignored.
  for (const [pool, until] of Object.entries(rt.store.poolPauses())) {
    if (rt.pools.has(pool)) quotas.set(pool, { ...EMPTY_QUOTA, pausedUntil: until });
  }

  const count = (pool: string) => [...running.values()].filter((r) => r.pool === pool).length;

  /** Starts a JobActor for `lease`. Returns false, after handing the job back, when that isn't possible. */
  async function spawnJob(lease: Lease, pool: string, requestedAt: number): Promise<boolean> {
    const cfg = rt.pools.get(pool);
    if (!cfg) {
      rt.store.appendEvent({ jobId: lease.jobId, type: "error", data: { message: `unknown pool ${pool}` } });
      await rt.leases.requeue({ lease, refundAttempt: true });
      return false;
    }
    let ref: ActorRef;
    try {
      ref = ctx.spawn(JobActor, { args: [rt, lease, cfg, ctx.self, requestedAt] });
    } catch (err) {
      // Typically the system is shutting down: hand the job back rather than let its lease expire.
      rt.store.appendEvent({ jobId: lease.jobId, type: "error", data: { message: `spawn failed: ${errorMessage(err)}` } });
      await rt.leases.requeue({ lease, refundAttempt: true });
      return false;
    }
    ctx.watch(ref);
    running.set(lease.jobId, { pool, ref });
    return true;
  }

  let adoptPending = false;
  const bootedAt = rt.now();

  /**
   * Stops harnesses this node started for jobs it no longer holds: the job was
   * reclaimed while this daemon was down, or its adoption was refused.
   */
  function sweepOrphans(): void {
    for (const { jobId, runtime } of rt.store.unexitedRuntimes()) {
      if (running.has(jobId)) continue;
      const handle = HandleSchema.safeParse(runtime);
      if (!handle.success) continue;
      const { pgid, unit } = handle.data.handle;
      if (rt.processes.status({ pgid, unit }, jobPaths(rt.config.dataDir, jobId).exitCode).kind === "running") {
        rt.processes.kill({ pgid, unit }, "SIGKILL");
        rt.store.appendEvent({ jobId, type: "orphan-killed", data: { pgid, unit, node: rt.owner } });
      }
      // Either way the process is gone now: never signal that pgid again.
      rt.store.forgetHandle(jobId);
    }
  }

  /** Re-attaches to jobs this node held before a restart. */
  async function adopt(): Promise<void> {
    adoptPending = false;
    const ttlMs = rt.config.limits.leaseTtlSec * 1000;
    for (const held of rt.store.activeLeases(rt.owner)) {
      if (running.has(held.jobId)) continue;
      try {
        const requestedAt = rt.now();
        const lease = await rt.leases.renewLease({ lease: held, ttlMs, now: requestedAt });
        rt.store.appendEvent({ jobId: lease.jobId, type: "adopted", data: { owner: rt.owner } });
        await spawnJob(lease, held.pool, requestedAt);
      } catch (err) {
        if (err instanceof LeaseUnavailableError) {
          // The hub isn't reachable yet (typically right after this node started): try again on a later tick.
          adoptPending = true;
          return;
        }
        rt.store.appendEvent({ jobId: held.jobId, type: "error", data: { message: `adopt failed: ${errorMessage(err)}` } });
      }
    }
    // Every job this node still holds is adopted by now; any other harness of ours is an orphan.
    sweepOrphans();
  }

  function spentUsd(key: string, now: number): number | null {
    const budget = rt.pools.get(key)?.budget;
    return budget ? rt.store.spendSince({ pool: key, since: budgetWindowStart(budget, now) }) : null;
  }

  function overSpentPools(now: number): Set<string> {
    return new Set([...rt.pools.keys()].filter((key) => overBudget(rt.pools.get(key)?.budget, spentUsd(key, now) ?? 0)));
  }

  /** Why `key` can't start a job now, or `null` when it can. */
  function blocker(key: string, now: number, overSpent: ReadonlySet<string>): PoolBlocker | null {
    const pool = rt.pools.get(key);
    if (!pool?.enabled) return "disabled";
    if (count(key) >= pool.concurrency) return "full";
    if (overSpent.has(key)) return "over-budget";
    return startBlocker({ state: quotas.get(key) ?? EMPTY_QUOTA, rule: pool.rate, now });
  }

  /** Why `job` isn't running on this node's candidate pools. Lane and unknown-pool reasons are the gateway's. */
  function poolReasons(job: JobRecord): WaitReason[] {
    if (job.status !== "queued") return [];
    const reasons: WaitReason[] = [];
    const now = rt.now();
    const overSpent = overSpentPools(now);
    for (const pool of job.candidates) {
      if (!rt.pools.has(pool)) continue;
      const b = blocker(pool, now, overSpent);
      if (b === null) reasons.push({ kind: "queue", pool });
      else reasons.push({ kind: "pool", pool, blocker: b, until: b === "paused" ? (quotas.get(pool)?.pausedUntil ?? null) : null });
    }
    return reasons;
  }

  /**
   * Pools on other nodes that look able to start a job, judged from the
   * replicated history (enabled, below concurrency, not paused, within budget).
   * Their rate quotas live on their own node and are not known here.
   */
  function remoteAvailable(now: number): string[] {
    const active = rt.store.activePoolCounts();
    const pauses = rt.store.poolPauses();
    // A node that is down can't take the job, however free its replicated state looks.
    const live = new Set(rt.peers.others());
    return rt.config.pools
      .filter((p) => poolNode(rt.config, p) !== rt.owner && live.has(poolNode(rt.config, p)))
      .filter((p) => {
        const key = poolKey(p);
        if (!p.enabled || (active[key] ?? 0) >= p.concurrency) return false;
        if ((pauses[key] ?? 0) > now) return false;
        return !(p.budget && overBudget(p.budget, rt.store.spendSince({ pool: key, since: budgetWindowStart(p.budget, now) })));
      })
      .map(poolKey);
  }

  /** One scheduling pass. While the hub is unreachable it ends early; the next tick tries again. */
  async function schedule(): Promise<void> {
    try {
      await schedulePass();
    } catch (err) {
      if (!(err instanceof LeaseUnavailableError)) throw err;
    }
  }

  async function schedulePass(): Promise<void> {
    if (adoptPending) await adopt();
    const now = rt.now();
    // Only the lease authority reclaims, so expiry is judged by one clock. A hub that just
    // started holds expiry times from before its outage: it waits one TTL first, so runners
    // whose jobs are still alive get their retried renewals in.
    if (rt.hub === rt.owner && (rt.config.cluster === undefined || now - bootedAt >= rt.config.limits.leaseTtlSec * 1000)) {
      for (const lease of await rt.leases.reclaimExpired(now)) {
        running.delete(lease.jobId);
        rt.store.appendEvent({ jobId: lease.jobId, type: "lease-expired", data: { owner: lease.owner, fence: lease.fence } });
      }
    }
    if (rt.pools.size === 0) return;
    const overSpent = overSpentPools(now);
    const available = (key: string): boolean => blocker(key, now, overSpent) === null;
    const elsewhere = remoteAvailable(now);
    const ttlMs = rt.config.limits.leaseTtlSec * 1000;

    // Repeat until no pool can take anything: a pool filling up can make jobs
    // that preferred it eligible for a pool visited earlier in this pass.
    for (let progress = true; progress; ) {
      progress = false;
      for (const key of rt.pools.keys()) {
        if (!available(key)) continue;
        const requestedAt = rt.now();
        const lease = await rt.leases.leaseNext({
          pool: key,
          owner: rt.owner,
          ttlMs,
          now,
          available: [...[...rt.pools.keys()].filter(available), ...elsewhere],
          lanes: rt.config.lanes,
        });
        if (lease === null) continue;
        const pool = rt.pools.get(key);
        quotas.set(key, recordStart({ state: quotas.get(key) ?? EMPTY_QUOTA, rule: pool?.rate, now }));
        rt.store.appendEvent({ jobId: lease.jobId, type: "leased", data: { pool: key, fence: lease.fence } });
        // A failed spawn (shutdown) ends this pass instead of leasing the same job again.
        if (!(await spawnJob(lease, key, requestedAt))) return;
        progress = true;
      }
    }
  }

  function forget(match: (id: JobId, r: Running) => boolean): void {
    for (const [id, r] of running) if (match(id, r)) running.delete(id);
  }

  // Adopt before the first tick: the cast is queued ahead of every interval message.
  ctx.self.cast({ method: "adopt", args: [] });
  self.sendInterval({ method: "tick", args: [] }, rt.config.limits.tickMs);

  return self
    .onCast("adopt", () => adopt())
    .onCast("tick", () => schedule())
    .onCast("poke", () => schedule())
    .onCast("jobDone", async (id: JobId) => {
      forget((jobId) => jobId === id);
      await schedule();
    })
    .onCast("rateLimited", async (pool: string, resetsAt: string | null, lease: Lease) => {
      // The store pauses the pool and requeues the job in one transaction, and leaseNext honours
      // the stored pause, so the job cannot be leased again to the pool that just hit its limit.
      const next = recordRateLimit({ state: quotas.get(pool) ?? EMPTY_QUOTA, resetsAt, now: rt.now() });
      quotas.set(pool, next);
      try {
        await rt.leases.pauseAndRequeue({ lease, pool, until: next.pausedUntil });
        rt.store.appendEvent({ jobId: lease.jobId, type: "requeued", data: { reason: "rate-limit", resetsAt } });
      } catch (err) {
        // Lost the lease (e.g. it expired and was reclaimed): the job is already back in the queue.
        rt.store.appendEvent({ jobId: lease.jobId, type: "requeue-skipped", data: { reason: errorMessage(err) } });
      }
      forget((id) => id === lease.jobId);
    })
    .onInfo("down", (msg: { actorRef: ActorRef }) => {
      forget((_id, r) => r.ref.id.id === msg.actorRef.id.id);
    })
    .onCall("poolReasons", (job: JobRecord): WaitReason[] => poolReasons(job))
    .onCall("stats", (): SchedulerStats => {
      const byPool: Record<string, string[]> = {};
      for (const [id, r] of running) (byPool[r.pool] ??= []).push(id);
      const paused: Record<string, number | null> = {};
      for (const [k, q] of quotas) paused[k] = q.pausedUntil;
      const now = rt.now();
      const budgets: Record<string, { spentUsd: number; limitUsd: number; exceeded: boolean }> = {};
      for (const [k, pool] of rt.pools) {
        const spent = spentUsd(k, now);
        if (pool.budget && spent !== null) budgets[k] = { spentUsd: spent, limitUsd: pool.budget.usd, exceeded: overBudget(pool.budget, spent) };
      }
      const counts = rt.store.activeLaneCounts();
      const lanes: Record<string, { active: number; concurrency: number | null; enabled: boolean }> = {};
      for (const [name, n] of Object.entries(counts)) lanes[name] = { active: n, concurrency: null, enabled: true };
      for (const [name, lane] of Object.entries(rt.config.lanes)) {
        lanes[name] = { active: counts[name] ?? 0, concurrency: lane.concurrency, enabled: lane.enabled };
      }
      return { running: byPool, paused, budgets, lanes };
    })
    .childSupervision({ strategy: "one-for-one", maxRestarts: 0, periodMs: 1000 });
});
