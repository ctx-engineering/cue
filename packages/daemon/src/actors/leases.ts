import { createActor, type ActorRef } from "libeam";
import { z } from "zod";
import { JobIdSchema, JobResultSchema, JobSpecSchema, PHASES, poolKey, poolNode } from "@cue/core";
import { LEASE_METHODS, StaleLeaseError, type HistoryRow, type HistoryStore, type Lease, type LeaseStore, type Store } from "@cue/store";
import { errorMessage, type Runtime } from "../runtime.js";

export type LeaseMethod = (typeof LEASE_METHODS)[number];

/**
 * A lease call's reply. `rows` are the authority's own history rows after the
 * seq the caller already held, so the caller applies them, without a gap,
 * before it acts on the result: the job rows that a submit, lease or phase
 * change wrote are then in its local store ahead of any event it appends.
 */
export type LeaseReply =
  | { readonly ok: true; readonly value: unknown; readonly rows: readonly HistoryRow[] }
  | { readonly ok: false; readonly stale: Lease; readonly rows: readonly HistoryRow[] }
  | { readonly ok: false; readonly error: string; readonly rows: readonly HistoryRow[] };

/** A lease call that could not reach the authority, or got no answer in time. The lease is left to expire. */
export class LeaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseUnavailableError";
  }
}

const LeaseSchema = z.object({ jobId: JobIdSchema, owner: z.string(), fence: z.number().int(), expiresAt: z.number() });
const LeaseInput = z.object({ lease: LeaseSchema });
const Inputs = {
  insertJob: z.object({ id: JobIdSchema, spec: JobSpecSchema, candidates: z.array(z.string()), client: z.string().nullable().optional() }),
  leaseNext: z.object({
    pool: z.string(),
    owner: z.string(),
    ttlMs: z.number().positive(),
    now: z.number(),
    available: z.array(z.string()).optional(),
    lanes: z.record(z.string(), z.object({ concurrency: z.number().int().positive(), enabled: z.boolean() })).optional(),
  }),
  renewLease: LeaseInput.extend({ ttlMs: z.number().positive(), now: z.number() }),
  setPhase: LeaseInput.extend({ phase: z.enum(PHASES) }),
  finish: LeaseInput.extend({ result: JobResultSchema }),
  requeue: LeaseInput.extend({ refundAttempt: z.boolean().optional() }),
  pauseAndRequeue: LeaseInput.extend({ pool: z.string(), until: z.number().nullable() }),
  requestCancel: JobIdSchema,
  reclaimExpired: z.number(),
  setPoolPause: z.object({ pool: z.string(), until: z.number().nullable() }),
} as const satisfies Record<LeaseMethod, z.ZodType>;

const MethodSchema = z.enum(LEASE_METHODS);

/**
 * The lease authority, registered as `cue.leases` on the hub. Serves every
 * {@link LeaseStore} operation from the hub's store and stamps leases,
 * renewals and reclaims with the hub's own clock, so expiry never compares two
 * machines' clocks. Its handler is synchronous and never calls out, so no call
 * cycle can reach it.
 */
export const LeaseAuthority = createActor((_ctx, self, rt: Pick<Runtime, "config" | "now">, store: Store) => {
  /** Runs one operation on the hub's store; the caller's `now` is ignored. */
  function run(method: LeaseMethod, input: unknown): unknown {
    switch (method) {
      case "insertJob": {
        const { client, ...job } = Inputs.insertJob.parse(input);
        return store.insertJob({ ...job, ...(client === undefined ? {} : { client }) });
      }
      case "leaseNext": {
        const q = Inputs.leaseNext.parse(input);
        // A node leases only the pools bound to it.
        const pool = rt.config.pools.find((p) => poolKey(p) === q.pool);
        if (pool === undefined || poolNode(rt.config, pool) !== q.owner) throw new Error(`pool ${q.pool} does not run on ${q.owner}`);
        const { available, lanes, ...rest } = q;
        return store.leaseNext({ ...rest, now: rt.now(), ...(available === undefined ? {} : { available }), ...(lanes === undefined ? {} : { lanes }) });
      }
      case "renewLease":
        return store.renewLease({ ...Inputs.renewLease.parse(input), now: rt.now() });
      case "setPhase":
        return store.setPhase(Inputs.setPhase.parse(input));
      case "finish":
        return store.finish(Inputs.finish.parse(input));
      case "requeue": {
        const { lease, refundAttempt } = Inputs.requeue.parse(input);
        return store.requeue({ lease, ...(refundAttempt === undefined ? {} : { refundAttempt }) });
      }
      case "pauseAndRequeue":
        return store.pauseAndRequeue(Inputs.pauseAndRequeue.parse(input));
      case "requestCancel":
        return store.requestCancel(Inputs.requestCancel.parse(input));
      case "reclaimExpired":
        Inputs.reclaimExpired.parse(input);
        return store.reclaimExpired(rt.now());
      case "setPoolPause":
        return store.setPoolPause(Inputs.setPoolPause.parse(input));
    }
  }

  function serve(method: unknown, input: unknown, since: unknown): LeaseReply {
    const after = typeof since === "number" ? since : 0;
    const rows = () => store.readHistory({ origin: store.origin, afterSeq: after, limit: 1_000_000 });
    const m = MethodSchema.safeParse(method);
    if (!m.success) return { ok: false, error: `unknown lease method ${String(method)}`, rows: [] };
    try {
      const value = run(m.data, input);
      return { ok: true, value: value ?? null, rows: rows() };
    } catch (err) {
      if (err instanceof StaleLeaseError) return { ok: false, stale: err.lease, rows: rows() };
      return { ok: false, error: errorMessage(err), rows: rows() };
    }
  }

  return self.onCall("op", (method: unknown, input: unknown, since: unknown) => serve(method, input, since));
});

const ReplySchema = z.object({
  ok: z.boolean(),
  value: z.unknown().optional(),
  stale: LeaseSchema.optional(),
  error: z.string().optional(),
  rows: z.array(z.custom<HistoryRow>((v) => typeof v === "object" && v !== null)),
});

/**
 * The {@link LeaseStore} of a node that is not the hub: every operation is a
 * call to `cue.leases`. The reply's rows are applied to the local store before
 * the call resolves, and a stale lease comes back as {@link StaleLeaseError}.
 * A call that can't reach the hub, or times out, throws {@link LeaseUnavailableError};
 * the hub may still have applied it.
 */
export function remoteLeaseStore(options: {
  readonly store: HistoryStore;
  readonly hub: string;
  readonly authority: () => Promise<ActorRef | null>;
  readonly timeoutMs: number;
}): LeaseStore {
  const { store, hub } = options;

  async function op(method: LeaseMethod, input: unknown): Promise<unknown> {
    let raw: unknown;
    try {
      const ref = await options.authority();
      if (ref === null) throw new Error("not registered");
      raw = await ref.call({ method: "op", args: [method, input, store.historyVector()[hub] ?? 0] }, options.timeoutMs);
    } catch (err) {
      throw new LeaseUnavailableError(`lease authority ${hub} unreachable: ${errorMessage(err)}`);
    }
    const reply = ReplySchema.parse(raw);
    store.applyHistory(reply.rows);
    if (reply.ok) return reply.value;
    if (reply.stale !== undefined) throw new StaleLeaseError(reply.stale);
    throw new Error(reply.error ?? "lease call failed");
  }

  /** The job as the local store now holds it: the reply's rows were applied first. */
  const localJob = (id: string) => {
    const rec = store.getJob(JobIdSchema.parse(id));
    if (rec === null) throw new Error(`job ${id} missing after the hub's reply`);
    return rec;
  };

  return {
    insertJob: async (input) => {
      await op("insertJob", input);
      return localJob(input.id);
    },
    leaseNext: async (input) => LeaseSchema.nullable().parse(await op("leaseNext", input)),
    renewLease: async (input) => LeaseSchema.parse(await op("renewLease", input)),
    setPhase: async (input) => void (await op("setPhase", input)),
    finish: async (input) => void (await op("finish", input)),
    requeue: async (input) => void (await op("requeue", input)),
    pauseAndRequeue: async (input) => void (await op("pauseAndRequeue", input)),
    requestCancel: async (id) => {
      await op("requestCancel", id);
      return store.getJob(id);
    },
    reclaimExpired: async (now) => z.array(LeaseSchema).parse(await op("reclaimExpired", now)),
    setPoolPause: async (input) => void (await op("setPoolPause", input)),
  };
}
