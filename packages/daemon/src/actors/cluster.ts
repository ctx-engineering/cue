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
export const HistoryServer = createActor((_ctx, self, store: HistoryStore) =>
  self.onCall("pull", (vector: unknown, limit: unknown): readonly HistoryRow[] => {
    const v = z.record(z.string(), z.number()).catch({}).parse(vector);
    return store.historyAfter(v, typeof limit === "number" ? Math.min(limit, PULL_LIMIT) : PULL_LIMIT);
  }),
);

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
    .onCall("pulledFrom", (node: unknown) => typeof node === "string" && pulled.has(node))
    .onCall("lastError", () => lastError);
});
