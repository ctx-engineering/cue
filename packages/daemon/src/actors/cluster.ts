import { createActor, type ActorRef, type System } from "libeam";
import { z } from "zod";
import { JobIdSchema } from "@cue/core";
import type { HistoryRow, HistoryStore } from "@cue/store";
import { errorMessage, jobPaths, lastLines, type Runtime } from "../runtime.js";

import { CUED_ROLE, nodeActor } from "../protocol.js";

export { CUED_ROLE, nodeActor } from "../protocol.js";
/** The lease authority, registered on the hub only. */
export const LEASES_NAME = "cue.leases";

/** How a daemon finds other daemons and their actors. */
export interface Peers {
  /** This node's id. */
  readonly self: string;
  /** Other daemons currently in the cluster (by gossip membership). */
  others(): readonly string[];
  lookup(name: string): Promise<ActorRef | null>;
}

export function systemPeers(system: System): Peers {
  const self = system.nodeId;
  return {
    self,
    others() {
      const cluster = system.cluster;
      const members = "getMembersByRole" in cluster && typeof cluster.getMembersByRole === "function" ? cluster.getMembersByRole(CUED_ROLE) : cluster.getMembers();
      return z
        .array(z.string())
        .parse(members)
        .filter((id) => id !== self);
    },
    lookup: (name) => system.getActorByName(name),
  };
}

const PULL_LIMIT = 1000;

/** This node's own history is ahead somewhere else: its identity is not unique, or its store is not its latest. */
export class IdentityConflictError extends Error {
  override readonly name = "IdentityConflictError";
}

/**
 * Serves this node's copy of the history to peers (`cue.history:<node>`). Its
 * handler reads the local store and never calls out, so two nodes pulling
 * from each other cannot form a call cycle.
 */
export const HistoryServer = createActor((_ctx, self, store: HistoryStore, verified: () => boolean) =>
  self
    .onCall("pull", (vector: unknown, limit: unknown): readonly HistoryRow[] => {
      const v = z.record(z.string(), z.number()).catch({}).parse(vector);
      const rows = store.historyAfter(v, typeof limit === "number" ? Math.min(limit, PULL_LIMIT) : PULL_LIMIT);
      // Until this node has checked it is the only one writing as itself, its own rows stay
      // here: an impostor must not get them into the cluster before it is refused.
      return verified() ? rows : rows.filter((r) => r.origin !== store.origin);
    })
    // The first and newest rows this node holds of `origin`, so that node can check they are its own.
    .onCall("ends", (origin: unknown): readonly HistoryRow[] => {
      if (typeof origin !== "string") return [];
      const seq = store.historyVector()[origin];
      if (seq === undefined) return [];
      return [...store.readHistory({ origin, afterSeq: 0, limit: 1 }), ...(seq > 1 ? store.readHistory({ origin, afterSeq: seq - 1, limit: 1 }) : [])];
    }),
);

/** What makes two copies of a history row the same row. */
const sameRow = (a: HistoryRow, b: HistoryRow) => a.seq === b.seq && a.at === b.at && a.kind === b.kind && a.jobId === b.jobId;

/** Serves this node's job files (`cue.files:<node>`): `logs` for a job that ran here. */
export const FilesServer = createActor((_ctx, self, rt: Runtime) =>
  self.onCall("tail", (id: unknown, lines: unknown): string[] =>
    lastLines(jobPaths(rt.config.dataDir, JobIdSchema.parse(id)).stdout, typeof lines === "number" ? lines : 100),
  ),
);

/**
 * Pulls the rows this node lacks from every other daemon on each tick and
 * applies them (idempotent, gap-free: see {@link HistoryStore.applyHistory}).
 * A node that was away catches up the same way. After new rows it pokes the
 * local scheduler, which may now have work for its pools.
 */
export const Replicator = createActor((_ctx, self, rt: Runtime, peers: Peers, onApplied: () => void, onConflict: (message: string) => void) => {
  /** Set once a peer turns out to hold history of this node's own origin that this store lacks. */
  let conflict: string | null = null;
  /** Peers this node has pulled from at least once (whose rows it has seen). */
  const pulled = new Set<string>();

  /** Pulls from one peer until it has nothing new. Returns the rows applied. */
  async function pullFrom(node: string): Promise<number> {
    const ref = await peers.lookup(nodeActor.history(node));
    if (ref === null) return 0;
    // A peer holding a row of this node's origin that differs from the row this node wrote at
    // that seq got it from another daemon writing under this node id. The first and newest rows
    // are compared: whichever of the two daemons pulls, one of them differs. (A peer ahead of
    // this node is caught below, before rows are applied.)
    const endsRaw: unknown = await ref.call({ method: "ends", args: [rt.store.origin] }, rt.config.cluster?.leaseTimeoutMs ?? 5000);
    const held = rt.store.historyVector()[rt.store.origin] ?? 0;
    for (const theirs of z.array(z.custom<HistoryRow>((v) => typeof v === "object" && v !== null)).parse(endsRaw)) {
      if (theirs.seq > held) continue;
      const mine = rt.store.readHistory({ origin: rt.store.origin, afterSeq: theirs.seq - 1, limit: 1 })[0];
      if (mine === undefined || !sameRow(mine, theirs)) {
        throw new IdentityConflictError(
          `${node} holds row ${theirs.seq} of node ${rt.store.origin}, but not the one this node wrote: another daemon runs under this node id (give one of them a new node.id)`,
        );
      }
    }
    let total = 0;
    for (let round = 0; round < 100; round++) {
      const rows: unknown = await ref.call({ method: "pull", args: [rt.store.historyVector(), PULL_LIMIT] }, rt.config.cluster?.leaseTimeoutMs ?? 5000);
      const batch = z.array(z.custom<HistoryRow>((v) => typeof v === "object" && v !== null)).parse(rows);
      // Only this node writes rows of its origin, so a peer can't be ahead of it there, unless
      // another daemon runs under this node id or this node's store was lost or restored.
      const own = rt.store.historyVector()[rt.store.origin] ?? 0;
      const ahead = batch.find((r) => r.origin === rt.store.origin && r.seq > own);
      if (ahead !== undefined) {
        throw new IdentityConflictError(
          `node ${rt.store.origin} holds history up to seq ${own}, but ${node} has its seq ${ahead.seq}: another daemon uses this node id, or this data dir was lost or restored from a backup (give this daemon a new node.id, or stop the other one)`,
        );
      }
      const applied = rt.store.applyHistory(batch);
      pulled.add(node);
      total += applied;
      if (applied === 0 || batch.length < PULL_LIMIT) break;
    }
    return total;
  }

  async function sync(): Promise<number> {
    if (conflict !== null) return 0;
    let total = 0;
    for (const node of peers.others()) {
      try {
        total += await pullFrom(node);
      } catch (err) {
        if (err instanceof IdentityConflictError) {
          conflict = err.message;
          onConflict(err.message);
          return total;
        }
        // A peer that is down or slow is retried on the next tick.
        lastError = `${node}: ${errorMessage(err)}`;
      }
    }
    if (total > 0) onApplied();
    return total;
  }

  let lastError: string | null = null;
  self.sendInterval({ method: "tick", args: [] }, rt.config.cluster?.syncIntervalMs ?? 500);
  return self
    .onCast("tick", async () => {
      await sync();
    })
    .onCall("sync", () => sync())
    .onCall("conflict", () => conflict)
    // With a node: whether this node has pulled from it. Without: whether it has pulled from
    // every daemon it currently sees, and sees at least one.
    .onCall("caughtUp", (node: unknown) => {
      if (typeof node === "string") return pulled.has(node);
      const others = peers.others();
      return others.length > 0 && others.every((n) => pulled.has(n));
    })
    .onCall("lastError", () => lastError);
});
