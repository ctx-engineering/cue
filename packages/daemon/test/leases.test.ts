// The lease authority and the remote lease store (M5 phase 2), and how a JobActor rides out an
// unreachable hub. No gossip: the authority runs in a local system and is called through its ref.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSystem, type System } from "libeam";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTerminal, JobSpecSchema, newJobId, parseConfig, type JobId } from "@cue/core";
import { claudeAdapter } from "@cue/harness";
import { openSqliteStore, StaleLeaseError, type LeaseStore, type Store } from "@cue/store";
import { LeaseAuthority, LeaseUnavailableError, poolMap, remoteLeaseStore, startCued, type Cued, type Runtime } from "@cue/daemon";

const FAKE = fileURLToPath(new URL("./fixtures/fake-harness.mjs", import.meta.url));

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000, label = "condition"): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("lease authority and remote lease store", () => {
  let system: System;
  let hubStore: Store;
  let runnerStore: Store;
  let remote: LeaseStore;
  const HUB_NOW = 1_000_000_000_000;

  beforeEach(() => {
    const config = parseConfig({
      node: { id: "hub" },
      cluster: { hub: "hub" },
      pools: [
        { harness: "claude", account: "a", node: "runner" },
        { harness: "claude", account: "h", node: "hub" },
      ],
    });
    hubStore = openSqliteStore(":memory:", { origin: "hub", now: () => HUB_NOW });
    runnerStore = openSqliteStore(":memory:", { origin: "runner" });
    system = createSystem({ nodeId: "hub" });
    // Only what the authority reads: the config and the hub's clock.
    const rt: Pick<Runtime, "config" | "now"> = { config, now: () => HUB_NOW };
    const authority = system.spawn(LeaseAuthority, { args: [rt, hubStore] });
    remote = remoteLeaseStore({ store: runnerStore, hub: "hub", authority: async () => authority, timeoutMs: 2000 });
  });
  afterEach(async () => {
    await system.shutdown();
    hubStore.close();
    runnerStore.close();
  });

  const spec = JobSpecSchema.parse({ prompt: "x", requester: "t" });
  const submit = async (): Promise<JobId> => {
    const id = newJobId();
    await remote.insertJob({ id, spec, candidates: ["claude:a"], client: null });
    return id;
  };

  it("applies the hub's rows before resolving, so the runner holds what it just wrote", async () => {
    const id = await submit();
    expect(runnerStore.getJob(id)?.status).toBe("queued");
    runnerStore.appendEvent({ jobId: id, type: "submitted", data: null });
    expect(runnerStore.historyVector()).toEqual({ hub: hubStore.historyVector()["hub"], runner: 1 });
  });

  it("stamps leases with the hub's clock, not the caller's", async () => {
    await submit();
    const lease = await remote.leaseNext({ pool: "claude:a", owner: "runner", ttlMs: 30_000, now: 0 });
    expect(lease?.expiresAt).toBe(HUB_NOW + 30_000);
    expect(runnerStore.getJob(lease?.jobId ?? newJobId())?.status).toBe("leased");
  });

  it("refuses to lease a pool to a node it isn't bound to", async () => {
    await submit();
    await expect(remote.leaseNext({ pool: "claude:a", owner: "elsewhere", ttlMs: 1000, now: 0 })).rejects.toThrow(/does not run on elsewhere/);
    await expect(remote.leaseNext({ pool: "claude:h", owner: "runner", ttlMs: 1000, now: 0 })).rejects.toThrow(/does not run on runner/);
  });

  it("turns a fenced-out write into StaleLeaseError on the runner", async () => {
    await submit();
    const lease = await remote.leaseNext({ pool: "claude:a", owner: "runner", ttlMs: 1000, now: 0 });
    if (lease === null) throw new Error("no lease");
    hubStore.reclaimExpired(HUB_NOW + 10_000);
    await expect(remote.setPhase({ lease, phase: "prepare" })).rejects.toBeInstanceOf(StaleLeaseError);
    expect(runnerStore.getJob(lease.jobId)?.status).toBe("queued");
  });

  it("reports an authority it can't reach as LeaseUnavailableError", async () => {
    const away = remoteLeaseStore({ store: runnerStore, hub: "hub", authority: async () => null, timeoutMs: 100 });
    await expect(away.reclaimExpired(0)).rejects.toBeInstanceOf(LeaseUnavailableError);
  });
});

describe("a JobActor when the hub doesn't answer", () => {
  let dir: string;
  let cued: Cued | null = null;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-outage-"));
  });
  afterEach(async () => {
    await cued?.shutdown();
    cued = null;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A single node whose lease calls fail as unreachable whenever `down(method, input)` says so. */
  const start = async (down: (method: keyof LeaseStore, input: unknown) => boolean) => {
    const config = parseConfig({
      dataDir: join(dir, "data"),
      node: { id: "n" },
      limits: { tickMs: 40, leaseTtlSec: 2 },
      pools: [{ harness: "claude", account: "a", bin: [process.execPath, FAKE] }],
    });
    expect(poolMap(config).size).toBe(1);
    const wrapLeases = (inner: LeaseStore): LeaseStore => {
      const guard =
        <A, R>(method: keyof LeaseStore, fn: (a: A) => Promise<R>) =>
        async (a: A): Promise<R> => {
          if (down(method, a)) throw new LeaseUnavailableError(`simulated: ${method}`);
          return fn(a);
        };
      return {
        insertJob: guard("insertJob", inner.insertJob),
        leaseNext: guard("leaseNext", inner.leaseNext),
        renewLease: guard("renewLease", inner.renewLease),
        setPhase: guard("setPhase", inner.setPhase),
        finish: guard("finish", inner.finish),
        requeue: guard("requeue", inner.requeue),
        pauseAndRequeue: guard("pauseAndRequeue", inner.pauseAndRequeue),
        requestCancel: guard("requestCancel", inner.requestCancel),
        reclaimExpired: guard("reclaimExpired", inner.reclaimExpired),
        setPoolPause: guard("setPoolPause", inner.setPoolPause),
      };
    };
    cued = await startCued({ config, adapters: [claudeAdapter], network: { kind: "local" }, killGraceMs: 300, wrapLeases });
    return cued;
  };

  const settle = (c: Cued, id: string) =>
    waitFor(async () => {
      const rec = await c.gateway.status(id);
      return rec !== null && isTerminal(rec.status) ? rec : undefined;
    }, 20_000, `job ${id}`);

  it("retries a phase change and the finish once the hub answers again, without a second run", async () => {
    const failed = new Set<string>();
    // Fail the first `setPhase(run)` and the first `finish`, once each.
    const c = await start((method, input) => {
      const phase = method === "setPhase" && typeof input === "object" && input !== null && "phase" in input ? String(input.phase) : "";
      const key = method === "setPhase" ? `setPhase:${phase}` : method;
      if ((key === "setPhase:run" || key === "finish") && !failed.has(key)) {
        failed.add(key);
        return true;
      }
      return false;
    });
    const { id } = await c.gateway.submit({ prompt: "say done", requester: "t" });
    const rec = await settle(c, id);
    expect(rec.status).toBe("succeeded");
    expect(rec.attempt).toBe(1);
    const types = (await c.gateway.events({ id })).map((e) => e.type);
    expect(types.filter((t) => t === "started")).toHaveLength(1);
    expect(types.filter((t) => t === "lease-unavailable")).toHaveLength(2);
    expect([...failed].sort()).toEqual(["finish", "setPhase:run"]);
  }, 30_000);

  it("stops its harness once the lease went a full TTL without renewal, and the job runs again", async () => {
    let firstFence: number | null = null;
    // Every renewal of the first attempt fails; later attempts renew normally.
    const c = await start((method, input) => {
      if (method !== "renewLease" || typeof input !== "object" || input === null || !("lease" in input)) return false;
      const lease = input.lease;
      const fence = typeof lease === "object" && lease !== null && "fence" in lease && typeof lease.fence === "number" ? lease.fence : -1;
      firstFence ??= fence;
      return fence === firstFence;
    });
    const { id } = await c.gateway.submit({ prompt: "sleep 5; say done", requester: "t" });
    const rec = await settle(c, id);
    expect(rec.status).toBe("succeeded");
    expect(rec.attempt).toBe(2);
    const events = await c.gateway.events({ id });
    const lost = events.find((e) => e.type === "lease-lost");
    expect(lost?.data).toMatchObject({ reason: "not renewed within the lease TTL" });
    expect(events.filter((e) => e.type === "started")).toHaveLength(2);
  }, 40_000);
});
