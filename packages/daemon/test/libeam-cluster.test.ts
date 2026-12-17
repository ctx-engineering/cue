// M5 Phase 0: pins the libeam behaviour across nodes that the multi-host design relies on (libeam >= 0.4.0).
// Node A runs in this process; node B is a child process so it can be crashed with SIGKILL.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createActor, createSystem, DistributedCluster, type ActorContext, type ActorRef, type System } from "libeam";

const PEER = fileURLToPath(new URL("./fixtures/libeam-peer.mjs", import.meta.url));
const COOKIE = "spike-cookie-0123456789abcdef";

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function named(lookup: { getActorByName(name: string): Promise<ActorRef | null> }, name: string): Promise<ActorRef> {
  const ref = await lookup.getActorByName(name);
  if (ref === null) throw new Error(`${name} not found`);
  return ref;
}

const peerOf = (ctx: ActorContext) => named(ctx, "spike.peer");

const log: string[] = [];
const downs: string[] = [];

const Probe = createActor((ctx, self) =>
  self
    .onCall("ping", () => {
      log.push("ping");
      return "pong";
    })
    // Awaits a remote call inside the handler: does the mailbox stay blocked meanwhile?
    .onCall("relay", async (ms: number) => {
      log.push("relay:start");
      const peer = await peerOf(ctx);
      await peer.call({ method: "sleep", args: [ms] }, 5000);
      log.push("relay:end");
      return "relayed";
    })
    // Asks the peer to call `ping` on this actor while this handler waits: a cycle.
    .onCall("cycle", async () => {
      log.push("cycle:start");
      const peer = await peerOf(ctx);
      const out: unknown = await peer.call({ method: "callBack", args: ["spike.probe"] }, 3000);
      log.push("cycle:end");
      return out;
    })
    // A handler that awaits only a local timer.
    .onCall("hold", async (ms: number) => {
      log.push("hold:start");
      await new Promise((r) => setTimeout(r, ms));
      log.push("hold:end");
      return ms;
    })
    // An async cast handler: the mailbox must await it before the next message (libeam >= 0.5.0).
    .onCast("holdCast", async (ms: number) => {
      log.push("cast:start");
      await new Promise((r) => setTimeout(r, ms));
      log.push("cast:end");
    })
    .onCall("watchPeer", async () => {
      ctx.watch(await peerOf(ctx));
      return true;
    })
    .onInfo("down", (msg: { actorRef: ActorRef; reason: unknown }) => {
      downs.push(`${msg.actorRef.id.systemId}:${JSON.stringify(msg.reason)}`);
    }),
);

describe("libeam across two nodes (M5 phase 0)", () => {
  let a: System | null = null;
  let b: ChildProcess | null = null;

  afterEach(async () => {
    b?.kill("SIGKILL");
    b = null;
    await a?.shutdown();
    a = null;
    log.length = 0;
    downs.length = 0;
  });

  async function start(): Promise<{ a: System; probe: ActorRef; port: number }> {
    // Each node binds port, port+1 (pub) and port+2 (gossip); the peer takes the next three. Stay
    // below Linux's ephemeral range (32768+), where outgoing connections can already hold a port.
    const port = 20000 + 6 * Math.floor(Math.random() * 666); // 20000-23999: this file only, see cli/test/support.ts
    a = await createSystem({
      type: "distributed",
      nodeId: "hub",
      port,
      bindAddress: "127.0.0.1",
      advertiseAddress: "127.0.0.1",
      seedNodes: [],
      cookie: COOKIE,
      roles: ["hub"],
      gossip: { gossipIntervalMs: 100, cleanupIntervalMs: 500, failureTimeoutMs: 1500, gossipFanout: 3, seedNodes: [] },
    });
    const probe = a.spawn(Probe, { name: "spike.probe" });
    const child = spawn(process.execPath, [PEER, String(port + 3), `127.0.0.1:${port + 2}`, COOKIE], { stdio: ["ignore", "pipe", "inherit"] });
    b = child;
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (d: Buffer) => d.toString().includes("ready") && resolve());
      child.on("exit", (code) => reject(new Error(`peer exited ${code}`)));
    });
    const sys = a;
    await waitFor(async () => ((await sys.getActorByName("spike.peer")) === null ? undefined : true), 10_000, "peer actor");
    return { a: sys, probe, port };
  }

  it("keeps an actor's mailbox blocked while its handler awaits a remote call", async () => {
    const { probe } = await start();
    const relay = probe.call({ method: "relay", args: [400] }, 5000);
    await new Promise((r) => setTimeout(r, 50));
    const ping = probe.call({ method: "ping", args: [] }, 5000);
    await Promise.all([relay, ping]);
    expect(log).toEqual(["relay:start", "relay:end", "ping"]);
  }, 20_000);

  // Since libeam 0.4.0 inbound remote calls go through the mailbox like local ones, so the M1
  // "one handler at a time" rule holds whatever node the sender is on.
  it("queues a remote call behind a suspended handler, so a call cycle blocks until it times out", async () => {
    const { probe } = await start();
    await expect(probe.call({ method: "cycle", args: [] }, 5000)).rejects.toThrow(/timed out/);
    await waitFor(() => (log.includes("ping") ? true : undefined), 5000, "queued ping");
    expect(log).toEqual(["cycle:start", "ping"]);
  }, 20_000);

  it("runs concurrent remote calls into one actor one after the other", async () => {
    const { a } = await start();
    const peer = await named(a, "spike.peer");
    await peer.call({ method: "fanIn", args: ["spike.probe", 2, 300] }, 5000);
    expect(log).toEqual(["hold:start", "hold:end", "hold:start", "hold:end"]);
  }, 20_000);

  // cue's scheduler and job actors await the async lease store inside onCast handlers, so two casts
  // into one actor must not overlap, and a call sent after them must wait for both.
  it("awaits async cast handlers one at a time, before a later call", async () => {
    const { probe } = await start();
    probe.cast({ method: "holdCast", args: [150] });
    probe.cast({ method: "holdCast", args: [150] });
    await probe.call({ method: "ping", args: [] }, 5000);
    expect(log).toEqual(["cast:start", "cast:end", "cast:start", "cast:end", "ping"]);
  }, 20_000);

  it("propagates roles and metadata through gossip", async () => {
    const { a } = await start();
    const cluster = a.cluster;
    if (!(cluster instanceof DistributedCluster)) throw new Error("expected a distributed cluster");
    await waitFor(() => (cluster.getMembersByRole("runner").includes("peer") ? true : undefined), 5000, "runner role");
    expect(cluster.getMembersByRole("hub")).toContain("hub");
    await waitFor(() => cluster.getMetadata("peer", "pools"), 5000, "metadata");
    expect(cluster.getMetadata("peer", "pools")).toBe("claude:default");
  }, 20_000);

  it("delivers down for a watched remote actor when its node crashes", async () => {
    const { probe, a } = await start();
    await probe.call({ method: "watchPeer", args: [] }, 5000);
    // ctx.watch sends watch:add without waiting for the answer. Kill only once it is established:
    // a kill while it is in flight produces down from the failed setup, not from failure detection.
    await new Promise((r) => setTimeout(r, 1000));
    const killedAt = Date.now();
    b?.kill("SIGKILL");
    await waitFor(() => (downs.length > 0 ? true : undefined), 15_000, "down after crash");
    const elapsed = Date.now() - killedAt;
    expect(downs).toEqual(['peer:{"type":"killed"}']);
    expect(a.cluster.getMembers()).not.toContain("peer");
    // Whichever detector fires first reaches handleNodeFailure (libeam >= 0.5.1): gossip here
    // (failureTimeoutMs 1500 + cleanupIntervalMs 500), else the heartbeat (about 5 s).
    expect(elapsed).toBeLessThan(7000);
    // Both detectors fire; the watcher still gets a single down.
    await new Promise((r) => setTimeout(r, 6000));
    expect(downs).toHaveLength(1);
  }, 40_000);
});
