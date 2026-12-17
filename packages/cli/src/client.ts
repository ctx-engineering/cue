import { randomBytes } from "node:crypto";
import { createSystem, DistributedCluster, type ActorRef, type System } from "libeam";
import { CUED_ROLE, GATEWAY_NAME, gatewayClient, nodeActor, type GatewayClient, type Signer } from "@cue/daemon/protocol";

/**
 * The CLI is itself a short-lived libeam node: it joins the cluster via
 * seeds (gossip `host:port`) with the shared cookie, finds a daemon's gateway
 * and calls it directly. Every daemon serves reads from its own copy of the
 * history, so the CLI prefers the daemon it joined through and falls back to
 * any other, then to the hub's `cue.gateway` (daemons before 0.4 register only that).
 */
export interface ClientOptions {
  readonly seeds: readonly string[];
  readonly cookie: string;
  /** Address this client binds and advertises (default 127.0.0.1). */
  readonly address?: string;
  /** Base port for this client (rpc, rpc+1, rpc+2). Default: random. */
  readonly port?: number;
  /** How long to wait for the gateway to appear. Default 10 s. */
  readonly timeoutMs?: number;
  /** Signs each request; omit for daemons without `clients`. */
  readonly signer?: Signer;
}

export interface CueClient {
  readonly gateway: GatewayClient;
  close(): Promise<void>;
}

const randomPort = () => 20000 + 3 * Math.floor(Math.random() * 10000);

async function join(options: ClientOptions): Promise<System> {
  const address = options.address ?? "127.0.0.1";
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await createSystem({
        type: "distributed",
        nodeId: `cue-cli-${process.pid}-${randomBytes(3).toString("hex")}`,
        port: options.port ?? randomPort(),
        bindAddress: address,
        advertiseAddress: address,
        seedNodes: [...options.seeds],
        cookie: options.cookie,
        gossip: { gossipIntervalMs: 100, cleanupIntervalMs: 2000, failureTimeoutMs: 5000, gossipFanout: 3, seedNodes: [...options.seeds] },
      });
    } catch (err) {
      lastError = err;
      if (options.port !== undefined || !/EADDRINUSE|in use/i.test(String(err))) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Daemons in the cluster, the ones reached through a seed first. */
function daemons(system: System, seeds: readonly string[]): string[] {
  const cluster = system.cluster;
  if (!(cluster instanceof DistributedCluster)) return [];
  const ids = cluster.getMembersByRole(CUED_ROLE);
  const viaSeed = (id: string) => {
    const gossip = cluster.getLivePeers().find((p) => p.id === id)?.gossipAddress ?? "";
    return seeds.some((seed) => gossip.endsWith(`//${seed}`) || gossip === seed) ? 0 : 1;
  };
  return [...ids].sort((a, b) => viaSeed(a) - viaSeed(b));
}

export async function connect(options: ClientOptions): Promise<CueClient> {
  if (options.seeds.length === 0) throw new Error("no seeds: set CUE_SEEDS to the daemon's gossip address (host:port+2)");
  if (options.cookie.length < 16) throw new Error("CUE_COOKIE must be at least 16 characters");
  const system = await join(options);
  const started = Date.now();
  const until = started + (options.timeoutMs ?? 10_000);
  const done = (ref: ActorRef): CueClient => ({ gateway: gatewayClient(ref, options.signer ? { signer: options.signer } : {}), close: () => system.shutdown() });
  try {
    for (;;) {
      for (const node of daemons(system, options.seeds)) {
        const ref = await system.getActorByName(nodeActor.gateway(node));
        if (ref === null) continue;
        const alive = await gatewayClient(ref, { timeoutMs: 2000 })
          .ping()
          .then(
            () => true,
            () => false,
          );
        if (alive) return done(ref);
      }
      // Give gossip a moment to report the daemons' roles before settling for the hub's name.
      const hub = Date.now() - started < 1000 ? null : await system.getActorByName(GATEWAY_NAME);
      if (hub) return done(hub);
      if (Date.now() > until) throw new Error(`no ${GATEWAY_NAME} reachable via ${options.seeds.join(", ")}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  } catch (err) {
    await system.shutdown();
    throw err;
  }
}
