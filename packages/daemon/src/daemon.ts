import { join } from "node:path";
import { createSystem, type System } from "libeam";
import { hubNode, messagingClient, poolKey, poolNode, type CueConfig } from "@cue/core";
import type { HarnessAdapter } from "@cue/harness";
import { localLeaseStore, openSqliteStore, type LeaseStore, type Store } from "@cue/store";
import { CUED_ROLE, FilesServer, HistoryServer, IdentityConflictError, LEASES_NAME, nodeActor, Replicator, systemPeers } from "./actors/cluster.js";
import { lockDataDir } from "./lock.js";
import { Gateway } from "./actors/gateway.js";
import { LeaseAuthority, remoteLeaseStore } from "./actors/leases.js";
import { Scheduler } from "./actors/scheduler.js";
import { createScriptHookRunner, type HookRunner } from "./hooks.js";
import { createProcessController, type ProcessController } from "./process.js";
import { GATEWAY_NAME, gatewayClient, type GatewayClient, type Signer } from "./protocol.js";
import { createNotifier } from "./notify.js";
import { MessagingService } from "./messaging/service.js";
import { startAgentSocket, type AgentSocket, type SinkFactory, type SinkSpec } from "./messaging/socket.js";
import { harnessSinkFactory } from "./messaging/claude.js";
import { sessionsFile } from "./messaging/sessions-file.js";
import { ensureDir, errorMessage, poolMap, type Runtime } from "./runtime.js";

/**
 * Supervision tree (every daemon; `<node>` is its `node.id`):
 *
 *   libeam system
 *   ├── LeaseAuthority  hub only, named "cue.leases": grants, renews and reclaims every lease
 *   ├── HistoryServer   "cue.history:<node>": serves this node's history rows to peers
 *   ├── FilesServer     "cue.files:<node>": serves `logs` for jobs that ran here
 *   ├── Replicator      pulls missing history rows from every other daemon
 *   ├── Gateway         "cue.gateway:<node>" (and "cue.gateway" on the hub): validates, routes,
 *   │                   reads the local history, sends lease changes to the hub
 *   └── Scheduler       "cue.scheduler:<node>": leases queued jobs for this node's pools within
 *       │               concurrency and quota, adopts this node's jobs after a restart;
 *       │               on the hub it also reclaims expired leases
 *       └── JobActor   one per attempt; walks prepare → run → post → finalize from the stored phase,
 *                      owns its harness process (start, tail, cancel, timeout) through the ProcessController
 *
 * Without `cluster` in the config the node is its own hub and the tree is the same.
 * Harness processes are detached: stopping the daemon leaves them running and
 * a restarted daemon (same node id) re-attaches to them.
 */
export interface CuedOptions {
  readonly config: CueConfig;
  readonly adapters: readonly HarnessAdapter[];
  /**
   * `distributed` (default) joins/forms a libeam cluster on `config.node.port`
   * so `cue` client nodes can reach the gateway. `local` runs without any
   * network listener (tests, embedding).
   */
  readonly network?: { readonly kind: "distributed"; readonly cookie?: string } | { readonly kind: "local" };
  readonly processes?: ProcessController;
  readonly hooks?: HookRunner;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly killGraceMs?: number;
  /** Wraps this node's lease store (tests: simulate an unreachable hub). */
  readonly wrapLeases?: (leases: LeaseStore) => LeaseStore;
  /** Builds the sinks of registering sessions (default: Claude Code's inbox socket). */
  readonly agentSinks?: SinkFactory;
  /** Whether a saved session may be restored at boot (default: the Claude process check). */
  readonly restorable?: (spec: SinkSpec) => string | null;
  /**
   * The local agent socket path. Default: none, so embedding and tests never
   * touch the home folder; the `cued` binary passes `agentSocketPath(config)`.
   */
  readonly agentSocket?: string;
  /** Interval of the messaging delivery tick. Default 1000 ms. */
  readonly messagingTickMs?: number;
}

export interface Cued {
  readonly nodeId: string;
  /** In-process Gateway client sending unsigned requests (enough when no `clients` are configured). */
  readonly gateway: GatewayClient;
  /** In-process Gateway client whose requests are wrapped by `signer`. */
  gatewayAs(signer: Signer): GatewayClient;
  readonly system: System;
  /** Stops the actors and closes the store. Harness processes keep running. */
  shutdown(): Promise<void>;
  /**
   * Settles when the daemon stopped itself, after finding another daemon writing
   * as this node (see {@link IdentityConflictError}); never settles otherwise.
   */
  readonly fatal: Promise<Error>;
}

/** Throws when one of this node's pools has no adapter or options its adapter rejects. Other nodes' pools are theirs to check. */
export function validatePools(config: CueConfig, adapters: readonly HarnessAdapter[]): void {
  for (const pool of poolMap(config).values()) {
    const adapter = adapters.find((a) => a.id === pool.harness);
    if (!adapter) throw new Error(`pool ${pool.harness}:${pool.account} uses unknown harness "${pool.harness}"`);
    try {
      adapter.validateOptions?.(pool.options);
    } catch (err) {
      throw new Error(`pool ${pool.harness}:${pool.account} has invalid options: ${errorMessage(err)}`);
    }
  }
}

/**
 * What `cued --check` prints for a config that loads and validates: this node,
 * the cluster, which pools run here and which run elsewhere. Throws like
 * `startCued` would for a config it refuses, without opening the store or the network.
 */
export function describeConfig(config: CueConfig, adapters: readonly HarnessAdapter[]): string[] {
  validatePools(config, adapters);
  const here = config.pools.filter((p) => poolNode(config, p) === config.node.id);
  const elsewhere = config.pools.filter((p) => poolNode(config, p) !== config.node.id);
  const pool = (p: CueConfig["pools"][number]) => `${poolKey(p)} (concurrency ${p.concurrency}${p.enabled ? "" : ", disabled"})`;
  const lines = [
    `node ${config.node.id}, data in ${config.dataDir}, gossip ${config.node.advertiseAddress ?? config.node.bindAddress}:${config.node.port + 2}`,
    config.cluster === undefined ? "no cluster: a single node" : `cluster hub ${config.cluster.hub}${config.cluster.hub === config.node.id ? " (this node)" : ""}, peers ${config.cluster.peers.join(", ") || "none"}`,
    `pools here: ${here.map(pool).join(", ") || "none"}`,
  ];
  if (elsewhere.length > 0) lines.push(`pools on other nodes: ${elsewhere.map((p) => `${poolKey(p)}@${poolNode(config, p)}`).join(", ")}`);
  if (config.cluster !== undefined) {
    const unbound = config.pools.filter((p) => p.node === undefined).map(poolKey);
    if (unbound.length > 0) lines.push(`warning: ${unbound.join(", ")} ha${unbound.length === 1 ? "s" : "ve"} no node: each daemon would take ${unbound.length === 1 ? "it" : "them"} as its own; set pools[].node`);
  }
  const routed = new Set(config.routing.flatMap((r) => r.use));
  const unrouted = config.routing.length === 0 ? [] : config.pools.filter((p) => !routed.has(poolKey(p)) && !routed.has(p.harness)).map(poolKey);
  if (unrouted.length > 0) lines.push(`warning: no routing rule uses ${unrouted.join(", ")}; only jobs pinned with "harness" reach ${unrouted.length === 1 ? "it" : "them"}`);
  const messaging = config.messaging.enabled ? messagingClient(config) : null;
  lines.push(messaging === null ? "agent messaging: off" : `agent messaging: on, as client ${messaging}`);
  return lines;
}

export async function startCued(options: CuedOptions): Promise<Cued> {
  const { config } = options;
  ensureDir(config.dataDir);
  // One daemon per data dir: a second one would write the same origin's history twice.
  const unlock = lockDataDir(config.dataDir);
  const now = () => Date.now();
  let store: Store;
  try {
    store = openSqliteStore(join(config.dataDir, "cue.db"), { origin: config.node.id, now });
  } catch (err) {
    unlock();
    throw err;
  }
  const hooks = options.hooks ?? createScriptHookRunner();
  const hub = hubNode(config);
  const isHub = hub === config.node.id;

  const network = options.network ?? { kind: "distributed" };
  let system: System;
  try {
    validatePools(config, options.adapters);
    if (network.kind === "local") {
      if (config.cluster !== undefined) throw new Error("a cluster needs the distributed network");
      system = createSystem({ nodeId: config.node.id });
    } else {
      const cookie = network.cookie ?? process.env["CUE_COOKIE"];
      if (cookie === undefined || cookie.length < 16) throw new Error("CUE_COOKIE (at least 16 characters) is required");
      const seeds = config.cluster?.peers ?? [];
      system = await createSystem({
        type: "distributed",
        nodeId: config.node.id,
        port: config.node.port,
        bindAddress: config.node.bindAddress,
        ...(config.node.advertiseAddress === undefined ? {} : { advertiseAddress: config.node.advertiseAddress }),
        seedNodes: [...seeds],
        cookie,
        roles: isHub ? [CUED_ROLE, "hub"] : [CUED_ROLE],
        gossip: {
          gossipIntervalMs: config.node.gossipIntervalMs,
          cleanupIntervalMs: 2000,
          failureTimeoutMs: 5000,
          gossipFanout: 3,
          seedNodes: [...seeds],
        },
      });
    }
  } catch (err) {
    store.close();
    unlock();
    throw err;
  }

  const peers = systemPeers(system);
  const direct = isHub
    ? localLeaseStore(store)
    : remoteLeaseStore({ store, hub, authority: () => peers.lookup(LEASES_NAME), timeoutMs: config.cluster?.leaseTimeoutMs ?? 5000 });
  const leases = options.wrapLeases ? options.wrapLeases(direct) : direct;
  // Live sessions survive a restart through this file (0600: it holds their messaging tokens).
  const savedSessions = sessionsFile(join(config.dataDir, "agent-sessions.json"));
  const messaging =
    messagingClient(config) === null ? null : new MessagingService({ store, config, node: config.node.id, now, persist: (records) => savedSessions.save(records) });
  const rt: Runtime = {
    config,
    store,
    leases,
    adapters: new Map(options.adapters.map((a) => [a.id, a])),
    processes: options.processes ?? createProcessController(config.isolation),
    hooks,
    notify: createNotifier({ notifiers: config.notify, hooks, store }),
    owner: config.node.id,
    pools: poolMap(config),
    hub,
    peers,
    baseEnv: options.baseEnv ?? process.env,
    killGraceMs: options.killGraceMs ?? 10_000,
    now,
    messaging,
  };

  let verified = config.cluster === undefined;
  system.spawn(HistoryServer, { name: nodeActor.history(config.node.id), args: [store, () => verified] });
  system.spawn(FilesServer, { name: nodeActor.files(config.node.id), args: [rt] });
  let poke = (): void => undefined;
  let closed = false;
  let reportFatal = (_err: Error): void => undefined;
  const fatal = new Promise<Error>((resolve) => {
    reportFatal = resolve;
  });
  let agentSocket: AgentSocket | null = null;
  let messagingTick: NodeJS.Timeout | null = null;
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (messagingTick !== null) clearInterval(messagingTick);
    await agentSocket?.close();
    messaging?.close();
    await system.shutdown();
    store.close();
    unlock();
  };
  // Another daemon writing as this node: stop rather than let the two histories diverge.
  // While booting, startCued itself reports the conflict (below) instead.
  let booted = false;
  const onConflict = (message: string): void => {
    if (booted) void shutdown().finally(() => reportFatal(new IdentityConflictError(message)));
  };
  const replicator = system.spawn(Replicator, { args: [rt, peers, () => poke(), onConflict] });
  if (config.cluster !== undefined) {
    // Catch up before granting or taking leases, so the identity check, adoption, the orphan
    // sweep and the first lease see the current history. A runner keeps trying (bounded) until
    // it has pulled from the hub once; the hub, until it has pulled from every daemon it sees.
    // A hub that granted leases from a lost or old store would answer its runners' renewals as
    // stale, and they would stop healthy jobs. (Gossip introduces a node before its names.)
    const until = now() + 2 * config.cluster.leaseTimeoutMs;
    for (;;) {
      await replicator.call("sync", 2 * config.cluster.leaseTimeoutMs).catch(() => 0);
      const done: unknown = await replicator.call({ method: "caughtUp", args: isHub ? [] : [hub] }).catch(() => false);
      if (done === true || now() >= until) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const conflict: unknown = await replicator.call("conflict").catch(() => null);
    if (typeof conflict === "string") {
      await shutdown();
      throw new IdentityConflictError(conflict);
    }
    verified = true;
  }
  if (isHub) system.spawn(LeaseAuthority, { name: LEASES_NAME, args: [rt, store] });
  const scheduler = system.spawn(Scheduler, { name: nodeActor.scheduler(config.node.id), args: [rt] });
  poke = () => scheduler.cast("poke");
  const gateway = system.spawn(Gateway, { name: nodeActor.gateway(config.node.id), args: [rt, scheduler] });
  // The plain name, for clients that look up one gateway, belongs to the hub.
  if (isHub) system.spawn(Gateway, { name: GATEWAY_NAME, args: [rt, scheduler] });
  // From here on a conflict stops the running daemon; one found by a sync tick since the
  // check above stops it now.
  booted = true;
  const late: unknown = await replicator.call("conflict").catch(() => null);
  if (typeof late === "string") {
    await shutdown();
    throw new IdentityConflictError(late);
  }

  if (messaging !== null) {
    messagingTick = setInterval(() => messaging.tick(), options.messagingTickMs ?? 1000);
    messagingTick.unref();
    const path = options.agentSocket;
    if (path !== undefined) {
      try {
        agentSocket = await startAgentSocket({
          path,
          config,
          store,
          messaging,
          sinks: options.agentSinks ?? harnessSinkFactory(config),
          sessionsFile: savedSessions,
          ...(options.restorable === undefined ? {} : { restorable: options.restorable }),
        });
      } catch (err) {
        await shutdown();
        throw err;
      }
    }
  }

  return {
    nodeId: system.nodeId,
    gateway: gatewayClient(gateway),
    gatewayAs: (signer) => gatewayClient(gateway, { signer }),
    system,
    shutdown,
    fatal,
  };
}
