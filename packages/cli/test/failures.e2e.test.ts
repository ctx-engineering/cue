import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Cluster, FENCE_MARGIN_MS, groupAlive, LEASE_TTL_MS, waitFor, type Event, type NodeId } from "./cluster.js";
import { buildAll } from "./support.js";

/**
 * M5 failure semantics with real processes: a hub and two runners, each a
 * `cued` child process. Runners are killed, frozen and restarted; the hub is
 * restarted. "Exactly once" is read from the hub's copy of the history.
 */
describe("failure semantics across real cued processes (M5 phase 3)", () => {
  let dir: string;
  let c: Cluster;

  beforeAll(() => buildAll(), 120_000);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-failures-"));
    c = new Cluster(dir);
  });
  afterEach(async () => {
    await c.stopAll();
    rmSync(dir, { recursive: true, force: true });
  });

  const types = (events: readonly Event[]) => events.map((e) => e.type);
  const count = (events: readonly Event[], type: string) => events.filter((e) => e.type === type).length;
  const pgidOf = (events: readonly Event[]) => {
    const pgid = events.find((e) => e.type === "started")?.data["pgid"];
    return typeof pgid === "number" ? pgid : undefined;
  };
  const startedOn = (node: NodeId, id: string) => waitFor(() => pgidOf(c.events(node, id)), 20_000, `${id} started on ${node}`);
  const finishedOn = (node: NodeId, id: string) =>
    waitFor(() => {
      const events = c.events(node, id);
      return events.some((e) => e.type === "finished") ? events : undefined;
    }, 60_000, `${id} finished, as seen by ${node}`);

  async function startAll(): Promise<void> {
    await c.start("hub");
    await c.start("runner-a");
    await c.start("runner-b");
  }

  /** The hub's view after a runner died mid-job: one reclaim, one second lease, one finish, on runner-b. */
  function expectMovedOnce(events: readonly Event[], id: string): void {
    expect(count(events, "lease-expired")).toBe(1);
    expect(count(events, "leased")).toBe(2);
    expect(count(events, "finished")).toBe(1);
    expect(events.find((e) => e.type === "finished")?.data["status"]).toBe("succeeded");
    expect(c.job("hub", id)).toMatchObject({ status: "succeeded", attempt: 2, node: "runner-b", pool: "claude:b" });
  }

  it("a runner whose daemon dies mid-job: the job moves to the other runner once, and the leftover harness is killed on restart", async () => {
    await startAll();
    const id = await c.submit({ prompt: "sleep 25; say done", labels: ["ab"] });
    const pgid = await startedOn("runner-a", id);

    await c.signal("runner-a", "SIGKILL");
    // cued alone died: its harness keeps running until runner-a comes back.
    expect(groupAlive(pgid)).toBe(true);
    await waitFor(() => (c.job("hub", id)?.node === "runner-b" ? true : undefined), 30_000, "lease on runner-b");

    await c.start("runner-a");
    await waitFor(() => (c.events("runner-a", id).some((e) => e.type === "orphan-killed") ? true : undefined), 20_000, "orphan-killed on runner-a");
    // SIGKILLed: gone once the kernel has torn the group down.
    await waitFor(() => (groupAlive(pgid) ? undefined : true), 5000, "the leftover harness gone");

    expectMovedOnce(await finishedOn("hub", id), id);
  }, 120_000);

  it("a runner machine that dies mid-job (daemon and harness): the job moves to the other runner once", async () => {
    await startAll();
    const id = await c.submit({ prompt: "sleep 6; say done", labels: ["ab"] });
    const pgid = await startedOn("runner-a", id);

    await c.signal("runner-a", "SIGKILL");
    process.kill(-pgid, "SIGKILL");
    expectMovedOnce(await finishedOn("hub", id), id);
    expect(types(c.events("hub", id))).not.toContain("lease-lost");
  }, 120_000);

  it(`a runner frozen longer than the lease TTL (${LEASE_TTL_MS} ms) stops its harness when it resumes, and its late writes are rejected`, async () => {
    await startAll();
    const id = await c.submit({ prompt: "sleep 8; say done", labels: ["ab"] });
    const pgid = await startedOn("runner-a", id);

    await c.signal("runner-a", "SIGSTOP");
    await waitFor(() => (c.events("hub", id).some((e) => e.type === "lease-expired") ? true : undefined), 20_000, "reclaim on the hub");
    await new Promise((r) => setTimeout(r, 1000));
    await c.signal("runner-a", "SIGCONT");

    // On resume, runner-a is past its fence: it kills its harness instead of writing as the holder.
    await waitFor(() => (c.events("runner-a", id).some((e) => e.type === "lease-lost") ? true : undefined), 20_000, "lease-lost on runner-a");
    await waitFor(() => (groupAlive(pgid) ? undefined : true), 5000, "runner-a's harness gone");

    const events = await finishedOn("hub", id);
    expect(count(events, "finished")).toBe(1);
    expect(count(events, "started")).toBe(2);
    expect(c.job("hub", id)).toMatchObject({ status: "succeeded", attempt: 2 });
  }, 120_000);

  it("a hub restarted within the outage budget (TTL/2 − fence margin): running jobs finish once, nothing is reclaimed", async () => {
    await startAll();
    const id = await c.submit({ prompt: "sleep 8; say done", labels: ["a"] });
    await startedOn("runner-a", id);

    // The outage must stay inside the worst-case budget (renewals at TTL/2, self-fence at TTL − margin).
    const down = Date.now();
    await c.signal("hub", "SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    await c.start("hub");
    expect(Date.now() - down).toBeLessThan(LEASE_TTL_MS / 2 - FENCE_MARGIN_MS);

    const events = await finishedOn("hub", id);
    for (const bad of ["lease-expired", "lease-lost"]) expect(types(events)).not.toContain(bad);
    expect(count(events, "started")).toBe(1);
    expect(c.job("hub", id)).toMatchObject({ status: "succeeded", attempt: 1, node: "runner-a" });
  }, 120_000);

  it("a hub down for longer than the lease TTL: the runner stops its job, which then runs once more", async () => {
    await startAll();
    const id = await c.submit({ prompt: "sleep 6; say done", labels: ["a"] });
    const pgid = await startedOn("runner-a", id);

    await c.signal("hub", "SIGKILL");
    await waitFor(() => (c.events("runner-a", id).some((e) => e.type === "lease-lost") ? true : undefined), 20_000, "self-fence on runner-a");
    await waitFor(() => (groupAlive(pgid) ? undefined : true), 5000, "runner-a's harness gone");
    await c.start("hub");

    const events = await finishedOn("hub", id);
    const lost = events.filter((e) => e.type === "lease-lost");
    expect(lost).toHaveLength(1);
    expect(lost[0]?.data["reason"]).toBe("not renewed within the lease TTL");
    expect(count(events, "finished")).toBe(1);
    expect(c.job("hub", id)).toMatchObject({ status: "succeeded", attempt: 2, node: "runner-a" });
  }, 120_000);

  it("a runner that was offline catches up on everything that happened meanwhile", async () => {
    await startAll();
    await c.signal("runner-b", "SIGTERM");
    const ids = [await c.submit({ prompt: "say one", labels: ["a"] }), await c.submit({ prompt: "say two", labels: ["a"] })];
    for (const id of ids) await finishedOn("hub", id);

    await c.start("runner-b");
    for (const id of ids) {
      const theirs = await finishedOn("runner-b", id);
      await waitFor(() => (JSON.stringify(c.events("runner-b", id)) === JSON.stringify(c.events("hub", id)) ? true : undefined), 10_000, `${id} events on runner-b`);
      expect(types(theirs)).toEqual(expect.arrayContaining(["submitted", "leased", "started", "finished"]));
      expect(c.job("runner-b", id)).toMatchObject({ status: "succeeded", node: "runner-a" });
    }
  }, 120_000);
});
