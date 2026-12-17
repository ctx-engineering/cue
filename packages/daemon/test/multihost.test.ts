// M5 phase 2: several daemons sharing one queue. A hub (the lease authority) and two runners,
// each with its own pool, all in this process on localhost ports.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTerminal, parseConfig, type CueConfigInput, type JobId } from "@cue/core";
import { claudeAdapter } from "@cue/harness";
import { startCued, type Cued, type JobRecordView } from "@cue/daemon";

const FAKE = fileURLToPath(new URL("./fixtures/fake-harness.mjs", import.meta.url));
const COOKIE = "multihost-cookie-0123456789";

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** What every node must agree on about a job. */
const summary = (j: JobRecordView) => ({ id: j.id, status: j.status, node: j.node, pool: j.pool, attempt: j.attempt, result: j.result?.status ?? null });

describe("several daemons sharing one queue (M5 phase 2)", () => {
  let dir: string;
  let nodes: Cued[] = [];
  // Each daemon binds port, port+1 and port+2. Below Linux's ephemeral range (32768+).
  let base = 0;

  const config = (id: string, peers: readonly string[], over: Partial<CueConfigInput> = {}) =>
    parseConfig({
      dataDir: join(dir, id),
      node: { id, port: base + 3 * ["hub", "runner-a", "runner-b"].indexOf(id), gossipIntervalMs: 100 },
      cluster: { hub: "hub", peers, syncIntervalMs: 100, leaseTimeoutMs: 1500 },
      limits: { tickMs: 50, leaseTtlSec: 3 },
      pools: [
        { harness: "claude", account: "h", node: "hub", bin: [process.execPath, FAKE] },
        { harness: "claude", account: "a", node: "runner-a", bin: [process.execPath, FAKE] },
        { harness: "claude", account: "b", node: "runner-b", bin: [process.execPath, FAKE] },
      ],
      routing: [
        { name: "to-h", match: { labels: ["h"] }, use: ["claude:h"] },
        { name: "to-a", match: { labels: ["a"] }, use: ["claude:a"] },
        { name: "to-b", match: { labels: ["b"] }, use: ["claude:b"] },
      ],
      ...over,
    });

  const start = async (id: string, peers: readonly string[]) => {
    const cued = await startCued({ config: config(id, peers), adapters: [claudeAdapter], network: { kind: "distributed", cookie: COOKIE }, killGraceMs: 300 });
    nodes.push(cued);
    return cued;
  };
  const hubSeed = () => `127.0.0.1:${base + 2}`;

  const settled = (cued: Cued, id: JobId) =>
    waitFor(async () => {
      const rec = await cued.gateway.status(id);
      return rec !== null && isTerminal(rec.status) ? rec : undefined;
    }, 20_000, `job ${id} on ${cued.nodeId}`);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-multihost-"));
    base = 20000 + 9 * Math.floor(Math.random() * 1300);
  });
  afterEach(async () => {
    for (const n of nodes.reverse()) await n.shutdown();
    nodes = [];
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs each job on its pool's node, and every node serves the same history and the logs", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const b = await start("runner-b", [hubSeed()]);
    const all = [hub, a, b];

    // Submitted through runner-a's gateway; leases come from the hub.
    const ids: Record<string, JobId> = {};
    const submit = (label: string) => a.gateway.submit({ prompt: `say hello-${label}`, requester: "tester", labels: [label] });
    // Until gossip has introduced the hub, a submission is refused rather than queued locally.
    ids["h"] = (await waitFor(() => submit("h").catch(() => undefined), 10_000, "hub reachable")).id;
    for (const label of ["a", "b"]) ids[label] = (await submit(label)).id;
    for (const [label, id] of Object.entries(ids)) {
      const rec = await settled(a, id);
      expect(rec.status).toBe("succeeded");
      expect(rec.node).toBe({ h: "hub", a: "runner-a", b: "runner-b" }[label]);
    }

    // Every node converges on the same jobs and the same events.
    const view = async (n: Cued) => (await n.gateway.list({ limit: 100 })).map(summary);
    const expected = await view(hub);
    expect(expected).toHaveLength(3);
    for (const n of all) await waitFor(async () => (JSON.stringify(await view(n)) === JSON.stringify(expected) ? true : undefined), 10_000, `${n.nodeId} jobs`);
    const events = async (n: Cued, id: JobId) => (await n.gateway.events({ id })).map((e) => `${e.at} ${e.type}`).sort();
    for (const id of Object.values(ids)) {
      // Converged: every node holds the same events, through the runner's last one.
      const agreed = await waitFor(async () => {
        const seen = await Promise.all(all.map((n) => events(n, id)));
        const first = JSON.stringify(seen[0]);
        return seen.every((e) => JSON.stringify(e) === first) && seen[0]?.some((e) => e.endsWith(" finished")) ? seen[0] : undefined;
      }, 10_000, `events of ${id} on every node`);
      expect(agreed).toEqual(expect.arrayContaining([expect.stringMatching(/ submitted$/), expect.stringMatching(/ leased$/), expect.stringMatching(/ started$/)]));
    }

    // `logs` is answered by the node that ran the job, whichever gateway is asked.
    for (const n of all) {
      for (const [label, id] of Object.entries(ids)) expect((await n.gateway.logs({ id })).join("\n")).toContain(`hello-${label}`);
    }

    // `stats` gathers every node's scheduler.
    const stats = await b.gateway.stats();
    expect(stats.unreachable).toBeUndefined();
  }, 60_000);

  it("cancels a job running on one runner through another node's gateway", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const b = await start("runner-b", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "sleep 30; say late", requester: "tester", labels: ["b"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    await waitFor(async () => ((await b.gateway.status(id))?.status === "running" ? true : undefined), 15_000, "running on runner-b");
    const reply = await hub.gateway.cancel(id);
    expect(reply.accepted).toBe(true);
    // The flag reaches runner-b's JobActor through replication; it kills the harness and finishes.
    const rec = await settled(a, id);
    expect(rec.status).toBe("cancelled");
    expect(rec.node).toBe("runner-b");
    expect((await b.gateway.events({ id })).map((e) => e.type)).toContain("killing");
  }, 60_000);

  it("leases only on the hub: a runner without it rejects submissions plainly", async () => {
    // runner-a alone: its seed (the hub) never comes up.
    const a = await start("runner-a", [hubSeed()]);
    await expect(a.gateway.submit({ prompt: "say x", requester: "tester", labels: ["a"] })).rejects.toThrow(/needs the hub \(hub\), which is unreachable/);
    expect(await a.gateway.list({})).toEqual([]);
  }, 30_000);
});
