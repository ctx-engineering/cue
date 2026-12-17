import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JobSpecSchema, parseJobId, type JobId, type JobResult, type JobSpecInput } from "@cue/core";
import { isEligible, openSqliteStore, StaleLeaseError, type HistoryRow, type Store } from "@cue/store";

let seq = 0;
const id = (): JobId => parseJobId(`job-20261120-${(++seq).toString(16).padStart(6, "0")}`);
const spec = (over: Partial<JobSpecInput> = {}) => JobSpecSchema.parse({ prompt: "do it", requester: "alice", ...over });

function result(jobId: JobId, status: JobResult["status"] = "succeeded"): JobResult {
  return {
    id: jobId,
    status,
    pool: "claude:a",
    exitCode: 0,
    error: null,
    report: "ok",
    costUsd: null,
    numTurns: null,
    sessionId: null,
    permissionDenials: 0,
    flags: [],
    startedAt: null,
    finishedAt: new Date().toISOString(),
  };
}

/** The v4 schema, frozen: no `jobs.node` and no history. */
const V4_SCHEMA = `

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  spec TEXT NOT NULL,
  status TEXT NOT NULL,
  phase TEXT,
  candidates TEXT NOT NULL,
  pool TEXT,
  priority INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires INTEGER,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  result TEXT,
  runtime TEXT,
  client TEXT
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs (status, priority, created_at);
CREATE INDEX IF NOT EXISTS jobs_lease ON jobs (lease_expires) WHERE lease_owner IS NOT NULL;
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, seq);

CREATE TABLE IF NOT EXISTS pool_state (
  pool TEXT PRIMARY KEY,
  paused_until INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_finished ON jobs (pool, finished_at) WHERE finished_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS nonces (
  client TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (client, nonce)
);
CREATE INDEX IF NOT EXISTS nonces_expires ON nonces (expires);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  client TEXT,
  method TEXT NOT NULL,
  ok INTEGER NOT NULL,
  reason TEXT,
  job_id TEXT
);
CREATE INDEX IF NOT EXISTS jobs_client ON jobs (client, status);`;

/** The v3 schema: no `client` column and no nonce/audit tables. */
const V3_SCHEMA = V4_SCHEMA.slice(0, V4_SCHEMA.indexOf("CREATE TABLE IF NOT EXISTS nonces")).replace(",\n  client TEXT", "");

const T0 = 1_000_000;
const lease = (s: Store, pool = "claude:a", owner = "node-1", now = T0) => s.leaseNext({ pool, owner, ttlMs: 1000, now });

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

/** Contract every Store implementation must satisfy. */
function storeContract(name: string, open: () => Store) {
  describe(`Store contract: ${name}`, () => {
    let s: Store;
    beforeEach(() => {
      s = open();
    });
    afterEach(() => s.close());

    it("inserts and reads back a queued job", () => {
      const j = id();
      const rec = s.insertJob({ id: j, spec: spec({ labels: ["x"] }), candidates: ["claude:a"] });
      expect(rec).toMatchObject({ id: j, status: "queued", attempt: 0, pool: null, cancelRequested: false, result: null });
      expect(s.getJob(j)?.spec.labels).toEqual(["x"]);
      expect(s.getJob(parseJobId("job-20261120-ffffff"))).toBeNull();
    });

    it("leases by priority then age, only for candidate pools", () => {
      const low = id();
      const high = id();
      const other = id();
      s.insertJob({ id: low, spec: spec({ priority: 90 }), candidates: ["claude:a"] });
      s.insertJob({ id: high, spec: spec({ priority: 10 }), candidates: ["claude:a", "claude:b"] });
      s.insertJob({ id: other, spec: spec({ priority: 0 }), candidates: ["codex:a"] });

      const first = lease(s);
      expect(first?.jobId).toBe(high);
      expect(first).toMatchObject({ owner: "node-1", fence: 1, expiresAt: T0 + 1000 });
      expect(s.getJob(high)).toMatchObject({ status: "leased", pool: "claude:a", attempt: 1 });
      expect(lease(s)?.jobId).toBe(low);
      expect(lease(s)).toBeNull();
      expect(lease(s, "codex:a")?.jobId).toBe(other);
    });

    it("walks phases, marks running and finishes", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      const l = must(lease(s));
      s.setPhase({ lease: l, phase: "prepare" });
      expect(s.getJob(j)).toMatchObject({ status: "leased", phase: "prepare", startedAt: null });
      s.setPhase({ lease: l, phase: "run" });
      expect(s.getJob(j)?.status).toBe("running");
      expect(s.getJob(j)?.startedAt).not.toBeNull();
      s.finish({ lease: l, result: result(j) });
      const done = must(s.getJob(j));
      expect(done).toMatchObject({ status: "succeeded", phase: "done" });
      expect(done.result?.report).toBe("ok");
      expect(() => s.setPhase({ lease: l, phase: "post" })).toThrow(StaleLeaseError);
    });

    it("rejects a non-terminal finish", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      const l = must(lease(s));
      expect(() => s.finish({ lease: l, result: { ...result(j), status: JSON.parse('"running"') } })).toThrow();
    });

    it("renews a live lease and rejects a forged one", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      const l = must(lease(s));
      expect(s.renewLease({ lease: l, ttlMs: 5000, now: T0 + 500 }).expiresAt).toBe(T0 + 5500);
      expect(() => s.renewLease({ lease: { ...l, fence: l.fence + 1 }, ttlMs: 1, now: T0 })).toThrow(StaleLeaseError);
      expect(() => s.renewLease({ lease: { ...l, owner: "other" }, ttlMs: 1, now: T0 })).toThrow(StaleLeaseError);
    });

    it("reclaims expired leases exactly once and fences out the old holder", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      const old = must(lease(s));
      expect(s.expiredLeases(T0 + 999)).toEqual([]);
      expect(s.expiredLeases(T0 + 1001).map((l) => l.jobId)).toEqual([j]);

      expect(s.reclaimExpired(T0 + 1001).map((l) => l.jobId)).toEqual([j]);
      expect(s.reclaimExpired(T0 + 1001)).toEqual([]);
      expect(s.getJob(j)).toMatchObject({ status: "queued", attempt: 1, pool: null });
      expect(() => s.setPhase({ lease: old, phase: "run" })).toThrow(StaleLeaseError);

      const next = must(lease(s, "claude:a", "node-2", T0 + 2000));
      expect(next.fence).toBeGreaterThan(old.fence);
      expect(s.getJob(j)?.attempt).toBe(2);
      expect(() => s.finish({ lease: old, result: result(j) })).toThrow(StaleLeaseError);
    });

    it("requeues with and without refunding the attempt", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      s.requeue({ lease: must(lease(s)), refundAttempt: true });
      expect(s.getJob(j)).toMatchObject({ status: "queued", attempt: 0 });
      s.requeue({ lease: must(lease(s)) });
      expect(s.getJob(j)).toMatchObject({ status: "queued", attempt: 1 });
    });

    it("accepts a retried finish, requeue or insert whose first reply was lost", () => {
      const j = id();
      const first = s.insertJob({ id: j, spec: spec({ labels: ["x"] }), candidates: ["claude:a"] });
      expect(s.insertJob({ id: j, spec: spec({ labels: ["x"] }), candidates: ["claude:a"] })).toEqual(first);
      expect(() => s.insertJob({ id: j, spec: spec({ labels: ["y"] }), candidates: ["claude:a"] })).toThrow(/different spec/);

      const l1 = must(lease(s));
      s.requeue({ lease: l1 });
      s.requeue({ lease: l1 });
      expect(s.getJob(j)).toMatchObject({ status: "queued", attempt: 1 });

      const l2 = must(lease(s));
      s.finish({ lease: l2, result: result(j) });
      const done = s.getJob(j);
      s.finish({ lease: l2, result: result(j) });
      expect(s.getJob(j)).toEqual(done);
      // Only the holder's own retry passes: an older fence is still stale.
      expect(() => s.finish({ lease: l1, result: result(j) })).toThrow(StaleLeaseError);
      expect(() => s.requeue({ lease: l2 })).toThrow(StaleLeaseError);
    });

    it("cancels queued jobs at once and flags running ones", () => {
      const queued = id();
      const running = id();
      s.insertJob({ id: queued, spec: spec({ priority: 99 }), candidates: ["claude:a"] });
      s.insertJob({ id: running, spec: spec({ priority: 1 }), candidates: ["claude:a"] });
      const l = must(lease(s));
      expect(l.jobId).toBe(running);

      expect(s.requestCancel(queued)).toMatchObject({ status: "cancelled", cancelRequested: true });
      expect(s.getJob(queued)?.result?.status).toBe("cancelled");
      expect(lease(s)).toBeNull();

      expect(s.requestCancel(running)).toMatchObject({ status: "leased", cancelRequested: true });
      s.finish({ lease: l, result: result(running, "cancelled") });
      expect(s.requestCancel(running)?.status).toBe("cancelled");
      expect(s.requestCancel(parseJobId("job-20261120-eeeeee"))).toBeNull();
    });

    it("turns an expired, cancel-requested lease into cancelled instead of requeueing", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      lease(s);
      s.requestCancel(j);
      s.reclaimExpired(T0 + 5000);
      expect(s.getJob(j)).toMatchObject({ status: "cancelled", phase: "done" });
      expect(s.getJob(j)?.result?.flags).toContain("lease-expired");
    });

    it("lists newest first with status, requester and limit filters", () => {
      const a = id();
      const b = id();
      const c = id();
      s.insertJob({ id: a, spec: spec({ requester: "alice" }), candidates: ["claude:a"] });
      s.insertJob({ id: b, spec: spec({ requester: "bob" }), candidates: ["claude:a"] });
      s.insertJob({ id: c, spec: spec({ requester: "alice" }), candidates: ["claude:a"] });
      s.requestCancel(c);
      expect(s.listJobs({}).map((r) => r.id)).toEqual([c, b, a]);
      expect(s.listJobs({ requester: "alice" }).map((r) => r.id)).toEqual([c, a]);
      expect(s.listJobs({ status: ["queued"] }).map((r) => r.id)).toEqual([b, a]);
      expect(s.listJobs({ limit: 1 }).map((r) => r.id)).toEqual([c]);
    });

    it("lists a node's active leases and keeps fenced runtime data per attempt", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      const l = must(lease(s));
      expect(s.activeLeases("node-1")).toEqual([{ ...l, pool: "claude:a" }]);
      expect(s.activeLeases("node-2")).toEqual([]);
      s.setRuntime({ lease: l, runtime: { pgid: 42, offset: 10 } });
      expect(s.getRuntime(j)).toEqual({ pgid: 42, offset: 10 });
      expect(() => s.setRuntime({ lease: { ...l, fence: 99 }, runtime: {} })).toThrow(StaleLeaseError);
      s.requeue({ lease: l });
      expect(s.getRuntime(j)).toBeNull();
      expect(s.activeLeases("node-1")).toEqual([]);
    });

    it("appends and pages events per job", () => {
      const j = id();
      const k = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      s.insertJob({ id: k, spec: spec(), candidates: ["claude:a"] });
      const e1 = s.appendEvent({ jobId: j, type: "submitted", data: { by: "alice" } });
      s.appendEvent({ jobId: k, type: "submitted", data: null });
      const e3 = s.appendEvent({ jobId: j, type: "output", data: "line" });
      expect(s.readEvents({ jobId: j }).map((e) => e.type)).toEqual(["submitted", "output"]);
      expect(s.readEvents({ jobId: j })[0]?.data).toEqual({ by: "alice" });
      expect(s.readEvents({ jobId: j, afterSeq: e1.seq }).map((e) => e.seq)).toEqual([e3.seq]);
      expect(s.readEvents({ jobId: j, limit: 1 })).toHaveLength(1);
    });

    it("leases by preference: a later pool only takes jobs whose earlier pools are unavailable", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a", "claude:b"] });
      const q = (pool: string, available: string[]) => s.leaseNext({ pool, owner: "n", ttlMs: 1000, now: T0, available });
      expect(q("claude:b", ["claude:a", "claude:b"])).toBeNull();
      expect(q("claude:b", ["claude:b"])?.jobId).toBe(j);
    });

    it("skips jobs in disabled lanes without blocking others behind them", () => {
      const blocked = id();
      const free = id();
      s.insertJob({ id: blocked, spec: spec({ lane: "x", priority: 1 }), candidates: ["claude:a"] });
      s.insertJob({ id: free, spec: spec({ priority: 2 }), candidates: ["claude:a"] });
      const l = s.leaseNext({ pool: "claude:a", owner: "n", ttlMs: 1000, now: T0, lanes: { x: { concurrency: 5, enabled: false } } });
      expect(l?.jobId).toBe(free);
      expect(s.activeLaneCounts()).toEqual({});
      expect(lease(s)?.jobId).toBe(blocked);
      expect(s.activeLaneCounts()).toEqual({ x: 1 });
    });

    it("counts a lane's active jobs inside the lease, up to and not past its cap", () => {
      const ids = [id(), id(), id()];
      for (const j of ids) s.insertJob({ id: j, spec: spec({ lane: "x" }), candidates: ["claude:a", "claude:b"] });
      const lanes = { x: { concurrency: 2, enabled: true } };
      const q = (pool: string) => s.leaseNext({ pool, owner: "n", ttlMs: 1000, now: T0, lanes });
      expect(q("claude:a")?.jobId).toBe(ids[0]);
      expect(q("claude:b")?.jobId).toBe(ids[1]);
      expect(q("claude:a")).toBeNull();
      expect(s.activeLaneCounts()).toEqual({ x: 2 });
    });

    it("leases nothing for a pool while its recorded pause lasts", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
      s.setPoolPause({ pool: "claude:a", until: T0 + 1000 });
      expect(s.leaseNext({ pool: "claude:a", owner: "n", ttlMs: 1000, now: T0 })).toBeNull();
      expect(s.leaseNext({ pool: "claude:a", owner: "n", ttlMs: 1000, now: T0 + 1000 })?.jobId).toBe(j);
    });

    it("pauses the pool and requeues the job in one step, keeping the pause for a stale lease", () => {
      const j = id();
      s.insertJob({ id: j, spec: spec(), candidates: ["claude:a", "claude:b"] });
      const l = must(lease(s));
      s.pauseAndRequeue({ lease: l, pool: "claude:a", until: T0 + 60_000 });
      expect(s.getJob(j)).toMatchObject({ status: "queued", attempt: 0 });
      expect(s.poolPauses()).toEqual({ "claude:a": T0 + 60_000 });
      expect(s.leaseNext({ pool: "claude:a", owner: "n", ttlMs: 1000, now: T0 })).toBeNull();
      // A retry of the same call finds the job already requeued; once it is leased again, the old lease is stale.
      s.pauseAndRequeue({ lease: l, pool: "claude:a", until: T0 + 60_000 });
      must(s.leaseNext({ pool: "claude:b", owner: "n", ttlMs: 1000, now: T0 }));
      expect(() => s.pauseAndRequeue({ lease: l, pool: "claude:b", until: T0 + 5 })).toThrow(StaleLeaseError);
      expect(s.poolPauses()).toEqual({ "claude:a": T0 + 60_000, "claude:b": T0 + 5 });
    });

    it("sums spend per pool inside a window", () => {
      const at = Date.now();
      for (const [cost, finishedAt] of [[0.5, at], [0.25, at - 60_000], [1, at - 3_600_000]] as const) {
        const j = id();
        s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
        s.finish({ lease: must(lease(s)), result: { ...result(j), costUsd: cost, finishedAt: new Date(finishedAt).toISOString() } });
      }
      expect(s.spendSince({ pool: "claude:a", since: at - 120_000 })).toBeCloseTo(0.75);
      expect(s.spendSince({ pool: "claude:b", since: 0 })).toBe(0);
    });

    it("persists and clears pool pauses", () => {
      expect(s.poolPauses()).toEqual({});
      s.setPoolPause({ pool: "claude:a", until: 123 });
      s.setPoolPause({ pool: "claude:a", until: 456 });
      s.setPoolPause({ pool: "codex:b", until: 7 });
      expect(s.poolPauses()).toEqual({ "claude:a": 456, "codex:b": 7 });
      s.setPoolPause({ pool: "codex:b", until: null });
      expect(s.poolPauses()).toEqual({ "claude:a": 456 });
    });

    it("records the submitting client, filters and counts unfinished jobs by it", () => {
      const a1 = id();
      const a2 = id();
      s.insertJob({ id: a1, spec: spec(), candidates: ["claude:a"], client: "alice" });
      s.insertJob({ id: a2, spec: spec(), candidates: ["claude:a"], client: "alice" });
      s.insertJob({ id: id(), spec: spec(), candidates: ["claude:a"], client: "bob" });
      s.insertJob({ id: id(), spec: spec(), candidates: ["claude:a"] });
      expect(s.getJob(a1)?.client).toBe("alice");
      expect(s.listJobs({ client: "alice" }).map((j) => j.id).sort()).toEqual([a1, a2].sort());
      expect(s.countUnfinished("alice")).toBe(2);
      s.requestCancel(a1);
      expect(s.countUnfinished("alice")).toBe(1);
      const l = must(lease(s));
      expect(l.jobId).toBe(a2);
      expect(s.countUnfinished("alice")).toBe(1);
      s.finish({ lease: l, result: result(a2) });
      expect(s.countUnfinished("alice")).toBe(0);
    });

    it("accepts a nonce once per client until it expires", () => {
      expect(s.useNonce({ client: "alice", nonce: "n1", expiresAt: 100, now: 0 })).toBe(true);
      expect(s.useNonce({ client: "alice", nonce: "n1", expiresAt: 100, now: 50 })).toBe(false);
      expect(s.useNonce({ client: "bob", nonce: "n1", expiresAt: 100, now: 50 })).toBe(true);
      // Expired nonces are pruned, so the same value is accepted again.
      expect(s.useNonce({ client: "alice", nonce: "n1", expiresAt: 300, now: 200 })).toBe(true);
    });

    it("appends audit records and reads them newest first", () => {
      s.appendAudit({ client: "alice", method: "submit", ok: true, reason: null, jobId: "job-20261120-aaaaaa" });
      s.appendAudit({ client: null, method: "list", ok: false, reason: "unauthorized: unsigned request", jobId: null });
      s.appendAudit({ client: "bob", method: "cancel", ok: false, reason: "forbidden", jobId: null });
      const all = s.readAudit({});
      expect(all.map((a) => a.method)).toEqual(["cancel", "list", "submit"]);
      expect(all[1]).toMatchObject({ client: null, ok: false, reason: "unauthorized: unsigned request" });
      expect(s.readAudit({ client: "alice" })).toHaveLength(1);
      expect(s.readAudit({ limit: 1 })[0]?.method).toBe("cancel");
    });
  });
}

describe("isEligible", () => {
  const job = { candidates: ["a", "b", "c"], lane: "x" };
  it("honours candidate order against available pools", () => {
    expect(isEligible(job, { pool: "a", available: ["a", "b"] })).toBe(true);
    expect(isEligible(job, { pool: "c", available: ["b", "c"] })).toBe(false);
    expect(isEligible(job, { pool: "c", available: ["c"] })).toBe(true);
    expect(isEligible(job, { pool: "c" })).toBe(true);
    expect(isEligible(job, { pool: "z" })).toBe(false);
  });
  it("rejects jobs in blocked lanes", () => {
    expect(isEligible(job, { pool: "a", blockedLanes: ["x"] })).toBe(false);
    expect(isEligible({ candidates: ["a"] }, { pool: "a", blockedLanes: ["x"] })).toBe(true);
  });
});

storeContract("sqlite :memory:", () => openSqliteStore(":memory:"));

describe("sqlite file store", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-store-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  storeContract("sqlite file", () => openSqliteStore(join(dir, `cue-${++seq}.db`)));

  it("survives reopen, and two connections cannot both lease one job", () => {
    const path = join(dir, "shared.db");
    const a = openSqliteStore(path);
    const b = openSqliteStore(path);
    const j = id();
    a.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    const la = lease(a, "claude:a", "a");
    const lb = lease(b, "claude:a", "b");
    expect([la, lb].filter(Boolean)).toHaveLength(1);
    a.close();
    b.close();

    const c = openSqliteStore(path);
    expect(c.getJob(j)?.status).toBe("leased");
    c.close();
  });

  it("migrates a v1 database by adding the runtime column", async () => {
    const path = join(dir, "v1.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(V3_SCHEMA.replace(",\n  runtime TEXT", ""));
    raw.exec("PRAGMA user_version = 1");
    raw.close();
    const st = openSqliteStore(path);
    const j = id();
    st.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    st.setRuntime({ lease: must(lease(st)), runtime: { ok: true } });
    expect(st.getRuntime(j)).toEqual({ ok: true });
    st.close();
  });

  it("migrates a v2 database by adding pool_state", async () => {
    const path = join(dir, "v2.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(V3_SCHEMA);
    raw.exec("DROP TABLE pool_state; DROP INDEX jobs_finished; PRAGMA user_version = 2");
    raw.close();
    const st = openSqliteStore(path);
    st.setPoolPause({ pool: "claude:a", until: 1 });
    expect(st.poolPauses()).toEqual({ "claude:a": 1 });
    st.close();
  });

  it("migrates a v3 database by adding the client column, nonces and audit", async () => {
    const path = join(dir, "v3.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(V3_SCHEMA);
    raw.exec("PRAGMA user_version = 3");
    raw.close();
    const st = openSqliteStore(path);
    const j = id();
    expect(st.insertJob({ id: j, spec: spec(), candidates: ["claude:a"], client: "bot" }).client).toBe("bot");
    expect(st.useNonce({ client: "bot", nonce: "n1", expiresAt: 10, now: 0 })).toBe(true);
    expect(st.appendAudit({ client: "bot", method: "submit", ok: true, reason: null, jobId: j }).ok).toBe(true);
    st.close();
  });

  it("migrates a v4 database by adding jobs.node and backfilling the history", async () => {
    const path = join(dir, "v4.db");
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec(V4_SCHEMA);
    raw.exec("PRAGMA user_version = 4");
    const ins = raw.prepare(
      `INSERT INTO jobs (id, spec, status, candidates, priority, created_at, client, lease_owner, fence, attempt) VALUES (?, ?, ?, '["claude:a"]', 5, ?, 'bot', ?, ?, ?)`,
    );
    const [done, running] = [id(), id()];
    ins.run(done, JSON.stringify(spec()), "succeeded", "2026-12-01T00:00:00.000Z", null, 1, 1);
    ins.run(running, JSON.stringify(spec()), "running", "2026-12-01T00:00:01.000Z", "mac", 1, 1);
    raw.prepare(`INSERT INTO events (job_id, at, type, data) VALUES (?, '2026-12-01T00:00:02.000Z', 'submitted', '{}')`).run(done);
    raw.exec(`INSERT INTO pool_state (pool, paused_until) VALUES ('claude:a', 99)`);
    raw.exec(`INSERT INTO audit (at, client, method, ok, reason, job_id) VALUES ('2026-12-01T00:00:03.000Z', 'bot', 'submit', 1, NULL, NULL)`);
    raw.close();

    const st = openSqliteStore(path, { origin: "n1" });
    expect(st.getJob(running)?.node).toBe("mac");
    expect(st.getJob(done)?.node).toBe("n1");
    expect(st.readHistory({}).map((r) => [r.origin, r.seq, r.kind, r.jobId])).toEqual([
      ["n1", 1, "job", done],
      ["n1", 2, "job", running],
      ["n1", 3, "pause", null],
      ["n1", 4, "event", done],
      ["n1", 5, "audit", null],
    ]);
    // A fresh store rebuilt from the backfilled history matches the migrated one.
    const copy = openSqliteStore(":memory:", { origin: "other" });
    copy.applyHistory(st.readHistory({}));
    expect(copy.listJobs({})).toEqual(st.listJobs({}));
    expect(copy.readEvents({ jobId: done })).toEqual(st.readEvents({ jobId: done }));
    expect(copy.poolPauses()).toEqual({ "claude:a": 99 });
    copy.close();
    st.close();
  });

  it("refuses a database from a newer schema", async () => {
    const path = join(dir, "future.db");
    openSqliteStore(path).close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    expect(() => openSqliteStore(path)).toThrow(/newer/);
  });
});

describe("history", () => {
  const clock = { t: T0 };
  const open = (origin: string) => openSqliteStore(":memory:", { origin, now: () => clock.t });

  /** Runs one of each change through `s` so its history covers every kind of row. */
  function exercise(s: Store): JobId[] {
    const ids = [id(), id(), id(), id(), id()];
    for (const j of ids) {
      s.insertJob({ id: j, spec: spec({ lane: "x" }), candidates: ["claude:a", "claude:b"], client: "bot" });
      s.appendEvent({ jobId: j, type: "submitted", data: { j } });
      clock.t += 10;
    }
    s.appendAudit({ client: "bot", method: "submit", ok: true, reason: null, jobId: ids[0] ?? null });
    const lanes = { x: { concurrency: 4, enabled: true } };
    const take = (pool: string) => must(s.leaseNext({ pool, owner: "mac", ttlMs: 1000, now: clock.t, lanes }));
    const a = take("claude:a");
    s.setPhase({ lease: a, phase: "prepare" });
    s.setPhase({ lease: a, phase: "run" });
    s.renewLease({ lease: a, ttlMs: 5000, now: clock.t });
    s.setRuntime({ lease: a, runtime: { pid: 1 } });
    s.finish({ lease: a, result: result(a.jobId) });
    const b = take("claude:a");
    s.pauseAndRequeue({ lease: b, pool: "claude:a", until: clock.t + 60_000 });
    const c = take("claude:b");
    s.requeue({ lease: c });
    s.requestCancel(must(ids[4]));
    const d = take("claude:b");
    s.requestCancel(d.jobId);
    const e = take("claude:b");
    s.reclaimExpired(clock.t + 10_000);
    s.setPoolPause({ pool: "claude:a", until: null });
    expect(s.getJob(e.jobId)?.status).toBe("queued");
    return ids;
  }

  it("rebuilds the same jobs, events, audit and pauses from another store's history", () => {
    const src = open("hub");
    const ids = exercise(src);
    const dst = open("replica");
    expect(dst.applyHistory(src.readHistory({ limit: 10_000 }))).toBe(src.readHistory({ limit: 10_000 }).length);
    expect(dst.listJobs({ limit: 100 })).toEqual(src.listJobs({ limit: 100 }));
    for (const j of ids) expect(dst.readEvents({ jobId: j })).toEqual(src.readEvents({ jobId: j }));
    expect(dst.readAudit({})).toEqual(src.readAudit({}));
    expect(dst.poolPauses()).toEqual(src.poolPauses());
    expect(dst.activeLaneCounts()).toEqual(src.activeLaneCounts());
    expect(dst.historyVector()).toEqual({ hub: src.historyVector()["hub"] });
  });

  it("keeps lease renewals and holder runtime out of the history", () => {
    const s = open("n");
    const j = id();
    s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    const l = must(lease(s));
    const before = s.historyVector()["n"];
    s.renewLease({ lease: l, ttlMs: 5000, now: T0 });
    s.setRuntime({ lease: l, runtime: { pid: 1 } });
    expect(s.historyVector()["n"]).toBe(before);
  });

  it("applies rows idempotently and numbers each origin's rows from 1 without gaps", () => {
    const src = open("hub");
    exercise(src);
    const rows: readonly HistoryRow[] = src.readHistory({ origin: "hub", limit: 10_000 });
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_r, i) => i + 1));
    const dst = open("replica");
    const half = Math.floor(rows.length / 2);
    expect(dst.applyHistory(rows.slice(0, half))).toBe(half);
    expect(dst.applyHistory(rows)).toBe(rows.length - half);
    expect(dst.applyHistory(rows)).toBe(0);
    expect(dst.listJobs({ limit: 100 })).toEqual(src.listJobs({ limit: 100 }));
    expect(dst.readHistory({ origin: "hub", afterSeq: half, limit: 10_000 })).toEqual(rows.slice(half));
  });

  it("never applies a row past a gap, so the vector keeps asking for the missing one", () => {
    const src = open("hub");
    exercise(src);
    const rows = src.readHistory({ origin: "hub", limit: 10_000 });
    const dst = open("replica");
    expect(dst.applyHistory(rows.slice(0, 3))).toBe(3);
    expect(dst.applyHistory(rows.slice(4, 6))).toBe(0);
    expect(dst.historyVector()).toEqual({ hub: 3 });
    expect(src.historyAfter(dst.historyVector()).map((r) => r.seq)).toEqual(rows.slice(3).map((r) => r.seq));
    expect(dst.applyHistory(src.historyAfter(dst.historyVector()))).toBe(rows.length - 3);
    expect(dst.listJobs({ limit: 100 })).toEqual(src.listJobs({ limit: 100 }));
  });

  it("ignores rows that claim to be its own origin", () => {
    const src = open("hub");
    exercise(src);
    const dst = open("hub");
    expect(dst.applyHistory(src.readHistory({ limit: 10_000 }))).toBe(0);
    expect(dst.listJobs({})).toEqual([]);
  });

  it("holds back an event until its job's row arrives from another origin", () => {
    const hub = open("hub");
    const runner = open("mac");
    const j = id();
    hub.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    runner.applyHistory(hub.historyAfter(runner.historyVector()));
    runner.appendEvent({ jobId: j, type: "started", data: { n: 1 } });
    runner.appendEvent({ jobId: j, type: "progress", data: { n: 2 } });
    const viewer = open("laptop");
    // The runner's events arrive first: nothing applies, nothing is skipped.
    expect(viewer.applyHistory(runner.historyAfter({ hub: 1 }))).toBe(0);
    expect(viewer.historyVector()).toEqual({});
    expect(viewer.applyHistory(hub.historyAfter({}))).toBe(1);
    expect(viewer.applyHistory(runner.historyAfter(viewer.historyVector()))).toBe(2);
    expect(viewer.readEvents({ jobId: j }).map((e) => e.type)).toEqual(["started", "progress"]);
    // In one batch, whatever its order, the job's row goes first.
    const other = open("phone");
    const batch = [...runner.historyAfter({ hub: 1 }), ...hub.historyAfter({})];
    expect(other.applyHistory(batch)).toBe(3);
    expect(other.historyVector()).toEqual({ hub: 1, mac: 2 });
  });

  it("serves every origin it holds after a peer's vector", () => {
    const hub = open("hub");
    const runner = open("mac");
    const j = id();
    hub.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    runner.applyHistory(hub.historyAfter({}));
    runner.appendEvent({ jobId: j, type: "a", data: null });
    runner.appendEvent({ jobId: j, type: "b", data: null });
    expect(runner.historyAfter({ mac: 1 }).map((r) => `${r.origin}/${r.seq}`)).toEqual(["hub/1", "mac/2"]);
    expect(runner.historyAfter({}, 1).map((r) => `${r.origin}/${r.seq}`)).toEqual(["hub/1", "mac/1"]);
  });

  it("records where a job ran and keeps it after the job finishes", () => {
    const s = open("n");
    const j = id();
    s.insertJob({ id: j, spec: spec(), candidates: ["claude:a"] });
    const l = must(s.leaseNext({ pool: "claude:a", owner: "mac", ttlMs: 1000, now: T0 }));
    s.finish({ lease: l, result: result(j) });
    expect(s.getJob(j)?.node).toBe("mac");
  });
});
