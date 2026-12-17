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
  /** Node ids started in this test, and when one last started again under the same id. */
  let started = new Set<string>();
  let rejoinedAt = 0;
  // Each daemon binds port, port+1 and port+2. Below Linux's ephemeral range (32768+).
  let base = 0;

  const config = (id: string, peers: readonly string[], over: Partial<CueConfigInput> = {}, slot = ["hub", "runner-a", "runner-b"].indexOf(id)) =>
    parseConfig({
      dataDir: join(dir, slot > 2 ? `${id}-${slot}` : id),
      node: { id, port: base + 3 * slot, gossipIntervalMs: 100 },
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

  const start = async (id: string, peers: readonly string[], wrapLeases?: (leases: LeaseStore) => LeaseStore, slot?: number, over: Partial<CueConfigInput> = {}) => {
    if (started.has(id)) rejoinedAt = Date.now();
    started.add(id);
    const cued = await startCued({
      config: config(id, peers, over, slot),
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
    // libeam 0.5.5: peers of a node that rejoined under the same id re-send group members at
    // 500 ms and 2 s, and those timers outlive shutdown (reported upstream). Let them run first.
    const settle = rejoinedAt + 2200 - Date.now();
    if (settle > 0) await new Promise((r) => setTimeout(r, settle));
    for (const n of nodes.reverse()) await n.shutdown();
    nodes = [];
    started = new Set();
    rejoinedAt = 0;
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

  it("refuses to start a runner whose data dir was lost, or a second daemon with a node id in use", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "say hi", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    await settled(hub, id);
    // The hub must hold runner-a's own rows (its events) before the check can see them.
    await waitFor(async () => ((await hub.gateway.events({ id })).some((e) => e.type === "finished") ? true : undefined), 10_000, "runner-a's events on the hub");

    // Same node id, its own data dir and port, while runner-a runs.
    await expect(start("runner-a", [hubSeed()], undefined, 3)).rejects.toThrow(/another daemon uses this node id, or this data dir was lost/);

    // runner-a again, from an empty data dir.
    nodes = nodes.filter((n) => n !== a);
    await a.shutdown();
    rmSync(join(dir, "runner-a"), { recursive: true, force: true });
    await expect(start("runner-a", [hubSeed()])).rejects.toThrow(/another daemon uses this node id, or this data dir was lost/);
  }, 30_000);

  it("a hub restarted from a lost data dir refuses to start, without making runners drop running jobs as stale", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = (prompt: string) => a.gateway.submit({ prompt, requester: "tester", labels: ["a"] });
    const { id: first } = await waitFor(() => submit("say hi").catch(() => undefined), 10_000, "hub reachable");
    await settled(a, first);
    const { id } = await submit("sleep 10; say late");
    await waitFor(async () => ((await a.gateway.events({ id })).some((e) => e.type === "started") ? true : undefined), 10_000, "started");

    nodes = nodes.filter((n) => n !== hub);
    await hub.shutdown();
    rmSync(join(dir, "hub"), { recursive: true, force: true });
    // The hub has no seeds; runner-a finds it again through its own seed. Either the boot
    // sync or a later one sees the conflict.
    // A slow sync tick: only the boot catch-up can find the conflict before runner-a's next renewal.
    const err = await start("hub", [], undefined, undefined, { cluster: { hub: "hub", peers: [], syncIntervalMs: 5000, leaseTimeoutMs: 1000 } }).then(
      (fresh) => fresh.fatal,
      (e: unknown) => e,
    );
    expect(String(err)).toMatch(/node hub holds history up to seq 0, but runner-a has its seq/);
    // The fresh hub never granted or renewed a lease, so runner-a was never told its lease is
    // stale; it only stops its harness once renewals have failed for the fence period.
    await new Promise((r) => setTimeout(r, 3000));
    const lost = (await a.gateway.events({ id })).filter((e) => e.type === "lease-lost");
    for (const e of lost) expect(JSON.stringify(e.data)).toContain("not renewed within the lease TTL");
  }, 40_000);

  it("refuses a second daemon under a node id in use even when both have history", async () => {
    // The impostor's data dir holds its own history as runner-a: more rows than the real one.
    mkdirSync(join(dir, "runner-a-3"), { recursive: true });
    const fake = openSqliteStore(join(dir, "runner-a-3", "cue.db"), { origin: "runner-a" });
    for (let i = 0; i < 30; i++) fake.appendAudit({ client: "impostor", method: "submit", ok: false, reason: "seeded", jobId: null });
    fake.close();

    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "say hi", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    await settled(hub, id);
    await waitFor(async () => ((await hub.gateway.events({ id })).some((e) => e.type === "finished") ? true : undefined), 10_000, "runner-a's events on the hub");

    await expect(start("runner-a", [hubSeed()], undefined, 3)).rejects.toThrow(/another daemon (runs under|uses) this node id/);
    // The impostor's rows never reached the cluster, so the real runner-a keeps running.
    const again = await a.gateway.submit({ prompt: "say again", requester: "tester", labels: ["a"] });
    expect(await settled(hub, again.id)).toMatchObject({ status: "succeeded", node: "runner-a" });
  }, 40_000);

  it("forgets a harness once it is gone, so a restart never signals its pgid", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "sleep 30; say late", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    await waitFor(async () => ((await a.gateway.events({ id })).some((e) => e.type === "started") ? true : undefined), 10_000, "started");
    await a.gateway.cancel(id);
    expect(await settled(hub, id)).toMatchObject({ status: "cancelled" });
    nodes = nodes.filter((n) => n !== a);
    await a.shutdown();
    const store = openSqliteStore(join(dir, "runner-a", "cue.db"), { origin: "runner-a" });
    expect(store.unexitedRuntimes()).toEqual([]);
    store.close();
  }, 30_000);

  it("a restarted runner stops its harness for a job reclaimed while it was down, then runs the job again", async () => {
    const hub = await start("hub", []);
    const a = await start("runner-a", [hubSeed()]);
    const submit = () => a.gateway.submit({ prompt: "sleep 12; say first", requester: "tester", labels: ["a"] });
    const { id } = await waitFor(() => submit().catch(() => undefined), 10_000, "hub reachable");
    const pgid = await waitFor(async () => {
      const started = (await a.gateway.events({ id })).find((e) => e.type === "started");
      const data: unknown = started?.data;
      return typeof data === "object" && data !== null && "pgid" in data && typeof data.pgid === "number" ? data.pgid : undefined;
    }, 10_000, "started");

    // The daemon goes down; its harness keeps running (as after a crash of cued alone).
    nodes = nodes.filter((n) => n !== a);
    await a.shutdown();
    await waitFor(async () => ((await hub.gateway.status(id))?.status === "queued" ? true : undefined), 10_000, "reclaim on the hub");
    expect(() => process.kill(-pgid, 0)).not.toThrow();

    const back = await start("runner-a", [hubSeed()]);
    await waitFor(async () => ((await back.gateway.events({ id })).some((e) => e.type === "orphan-killed") ? true : undefined), 10_000, "orphan-killed");
    expect(() => process.kill(-pgid, 0)).toThrow();
    const rec = await settled(back, id);
    expect(rec).toMatchObject({ status: "succeeded", node: "runner-a", attempt: 2 });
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
