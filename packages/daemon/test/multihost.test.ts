// M5 phase 2: several daemons sharing one queue. A hub (the lease authority) and two runners,
// each with its own pool, all in this process on localhost ports.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTerminal, JobSpecSchema, parseConfig, parseJobId, type CueConfigInput, type JobId } from "@cue/core";
import { claudeAdapter } from "@cue/harness";
import { LeaseUnavailableError, startCued, type Cued, type JobRecordView } from "@cue/daemon";
import { openSqliteStore, type LeaseStore } from "@cue/store";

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
      cluster: { hub: "hub", peers, syncIntervalMs: 100, leaseTimeoutMs: 1000 },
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
        { name: "a-then-b", match: { labels: ["ab"] }, use: ["claude:a", "claude:b"] },
      ],
      ...over,
    });

  const start = async (id: string, peers: readonly string[], wrapLeases?: (leases: LeaseStore) => LeaseStore) => {
    const cued = await startCued({
      config: config(id, peers),
      adapters: [claudeAdapter],
      network: { kind: "distributed", cookie: COOKIE },
      killGraceMs: 300,
      ...(wrapLeases ? { wrapLeases } : {}),
    });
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

  it("passes over a preferred pool whose node is down", async () => {
    const hub = await start("hub", []);
    const b = await start("runner-b", [hubSeed()]);
    // claude:a looks free in the replicated state, but runner-a never joined.
    const submit = () => hub.gateway.submit({ prompt: "say from-b", requester: "tester", labels: ["ab"] });
    await waitFor(() => (b.system.cluster.getMembers().includes("hub") ? true : undefined), 10_000, "runner-b joined");
    const { id } = await submit();
    const rec = await settled(hub, id);
    expect(rec).toMatchObject({ status: "succeeded", node: "runner-b", pool: "claude:b", attempt: 1 });
  }, 30_000);

  it("a restarted hub waits one lease TTL before reclaiming", async () => {
    // runner-a held a lease the hub granted before it went down, already past its expiry.
    mkdirSync(join(dir, "hub"), { recursive: true });
    const store = openSqliteStore(join(dir, "hub", "cue.db"), { origin: "hub" });
    const { id } = store.insertJob({ id: parseJobId("job-20261217-0000aa"), spec: JobSpecSchema.parse({ prompt: "say x", requester: "tester", labels: ["a"] }), candidates: ["claude:a"] });
    expect(store.leaseNext({ pool: "claude:a", owner: "runner-a", ttlMs: 1000, now: Date.now() - 10_000 })?.jobId).toBe(id);
    store.close();

    const startedAt = Date.now();
    const hub = await start("hub", []);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await hub.gateway.status(id))?.status).toBe("leased");
    await waitFor(async () => ((await hub.gateway.status(id))?.status === "queued" ? true : undefined), 5000, "reclaim");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(3000);
    expect((await hub.gateway.events({ id })).map((e) => e.type)).toContain("lease-expired");
  }, 30_000);

  it("a runner job longer than the lease TTL renews through the hub and finishes once", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "sleep 7; say done", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    const rec = await settled(hub, id);
    expect(rec).toMatchObject({ status: "succeeded", node: "runner-a", attempt: 1 });
    const types = (await hub.gateway.events({ id })).map((e) => e.type);
    for (const bad of ["lease-lost", "lease-unavailable", "lease-expired"]) expect(types).not.toContain(bad);
  }, 30_000);

  it("a runner that can't renew stops its job before the hub can reclaim it", async () => {
    const hub = await start("hub", []);
    // Every renewal from runner-a fails, as if the hub were cut off right after the lease.
    const a = await start("runner-a", [hubSeed()], (inner) => ({
      ...inner,
      renewLease: () => Promise.reject(new LeaseUnavailableError("simulated partition")),
    }));
    const submit = () => a.gateway.submit({ prompt: "sleep 30; say late", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    const at = (type: string, events: readonly { type: string; at: string }[]) => events.find((e) => e.type === type)?.at;
    const [lost, expired] = await waitFor(async () => {
      const events = await hub.gateway.events({ id });
      const pair = [at("lease-lost", events), at("lease-expired", events)];
      return pair.every((x) => x !== undefined) ? pair : undefined;
    }, 15_000, "lease-lost and lease-expired on the hub");
    // Both clocks are this process's, so they compare here. The runner stops a fence margin
    // (lease timeout 1000 ms + two 50 ms ticks) ahead of the hub's expiry, not merely first.
    expect(Date.parse(expired ?? "") - Date.parse(lost ?? "")).toBeGreaterThanOrEqual(500);
  }, 30_000);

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
