// A second libeam node in its own process, so a test can SIGKILL it (a crash, not a graceful leave).
// argv: <port> <seed gossip host:port> <cookie>. Prints "ready" once its actor is registered.
import process from "node:process";
import { setTimeout } from "node:timers";
import { createActor, createSystem } from "libeam";

const [port, seed, cookie] = process.argv.slice(2);

/** Registry names reach this node by gossip, so a lookup right after joining can miss. */
async function resolve(ctx, name) {
  for (let i = 0; i < 100; i++) {
    const ref = await ctx.getActorByName(name);
    if (ref !== null) return ref;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`${name} not found`);
}

const Peer = createActor((ctx, self) =>
  self
    .onCall("sleep", async (ms) => {
      await new Promise((r) => setTimeout(r, ms));
      return ms;
    })
    // Calls back into the caller's node: shows whether a handler awaiting a remote call can be re-entered.
    .onCall("callBack", async (name) => {
      const ref = await resolve(ctx, name);
      return await ref.call({ method: "ping", args: [] }, 5000);
    })
    // Fires concurrent remote calls at one actor, as several runners would at the hub.
    .onCall("fanIn", async (name, n, ms) => {
      const ref = await resolve(ctx, name);
      return await Promise.all(Array.from({ length: n }, () => ref.call({ method: "hold", args: [ms] }, 5000)));
    }),
);

const system = await createSystem({
  type: "distributed",
  nodeId: "peer",
  port: Number(port),
  bindAddress: "127.0.0.1",
  advertiseAddress: "127.0.0.1",
  seedNodes: [seed],
  cookie,
  roles: ["runner"],
  gossip: { gossipIntervalMs: 100, cleanupIntervalMs: 500, failureTimeoutMs: 1500, gossipFanout: 3, seedNodes: [seed] },
});
system.cluster.setMetadata?.("pools", "claude:default");
system.spawn(Peer, { name: "spike.peer" });
process.stdout.write("ready\n");
process.on("SIGTERM", () => void system.shutdown().then(() => process.exit(0)));
