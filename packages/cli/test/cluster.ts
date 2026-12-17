import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { COOKIE, CUED, FAKE, runCue, type Run } from "./support.js";

/**
 * A cluster of real `cued` processes (built dist) on localhost, for failure
 * tests: each node can be killed, frozen and restarted on its own. State is
 * read straight from each node's SQLite file (read-only), so assertions never
 * depend on the network that the test is breaking.
 */
export const NODES = ["hub", "runner-a", "runner-b"] as const;
export type NodeId = (typeof NODES)[number];

/** Long enough that a hub restart (about a second) fits in the worst-case outage budget: TTL/2 − (lease timeout + 2 ticks) = 1900 ms. */
export const LEASE_TTL_MS = 6000;
/** cluster.leaseTimeoutMs + 2 × tickMs, as configured below. */
export const FENCE_MARGIN_MS = 1000 + 2 * 50;

export interface Job {
  readonly id: string;
  readonly status: string;
  readonly attempt: number;
  readonly node: string | null;
  readonly pool: string | null;
}

export interface Event {
  readonly type: string;
  readonly at: string;
  readonly data: Record<string, unknown>;
}

export class Cluster {
  private readonly procs = new Map<NodeId, ChildProcess>();
  private readonly logs = new Map<NodeId, string>();
  /** Each daemon binds port, port+1 and port+2. Below Linux's ephemeral range (32768+). */
  private readonly base = 28000 + 9 * Math.floor(Math.random() * 222); // 28000-29999: failures suite only, see support.ts startDaemon

  constructor(readonly dir: string) {}

  port(node: NodeId): number {
    return this.base + 3 * NODES.indexOf(node);
  }

  dataDir(node: NodeId): string {
    return join(this.dir, node, "data");
  }

  /** Environment for `cue` pointing at `node`. */
  env(node: NodeId = "hub"): NodeJS.ProcessEnv {
    return { ...process.env, CUE_COOKIE: COOKIE, CUE_SEEDS: `127.0.0.1:${this.port(node) + 2}`, CUE_REQUESTER: "failure-tester" };
  }

  log(node: NodeId): string {
    return this.logs.get(node) ?? "";
  }

  private writeConfig(node: NodeId): string {
    const dir = join(this.dir, node);
    mkdirSync(dir, { recursive: true });
    const bin = `[${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE)}]`;
    const seeds = node === "hub" ? "[]" : `["127.0.0.1:${this.port("hub") + 2}"]`;
    const path = join(dir, "cue.yaml");
    writeFileSync(
      path,
      [
        `dataDir: ${this.dataDir(node)}`,
        `node: { id: ${node}, port: ${this.port(node)}, bindAddress: 127.0.0.1, gossipIntervalMs: 100 }`,
        `cluster: { hub: hub, peers: ${seeds}, syncIntervalMs: 100, leaseTimeoutMs: 1000 }`,
        `limits: { tickMs: 50, leaseTtlSec: ${LEASE_TTL_MS / 1000} }`,
        "messaging: { enabled: false }",
        "pools:",
        `  - { harness: claude, account: h, node: hub, bin: ${bin} }`,
        `  - { harness: claude, account: a, node: runner-a, bin: ${bin} }`,
        `  - { harness: claude, account: b, node: runner-b, bin: ${bin} }`,
        "routing:",
        '  - { name: to-a, match: { labels: ["a"] }, use: ["claude:a"] }',
        '  - { name: to-b, match: { labels: ["b"] }, use: ["claude:b"] }',
        '  - { name: a-then-b, match: { labels: ["ab"] }, use: ["claude:a", "claude:b"] }',
        "",
      ].join("\n"),
    );
    return path;
  }

  /** Starts (or restarts) `node` and waits until it reports up. */
  async start(node: NodeId): Promise<void> {
    const prev = this.procs.get(node);
    if (prev !== undefined && prev.exitCode === null && prev.signalCode === null) throw new Error(`${node} is already running`);
    const config = this.writeConfig(node);
    let log = "";
    const child = spawn(process.execPath, [CUED, config], { env: this.env(node), stdio: ["ignore", "ignore", "pipe"] });
    child.stderr?.on("data", (d: Buffer) => {
      log += d.toString();
      this.logs.set(node, (this.logs.get(node) ?? "") + d.toString());
    });
    this.procs.set(node, child);
    const until = Date.now() + 20_000;
    while (!log.includes("up;")) {
      if (Date.now() > until || child.exitCode !== null) throw new Error(`${node} did not start: ${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Sends `signal` to `node`'s cued; with SIGKILL, waits until it is gone. */
  async signal(node: NodeId, signal: NodeJS.Signals): Promise<void> {
    const child = this.procs.get(node);
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    const exited = signal === "SIGKILL" || signal === "SIGTERM" ? new Promise((r) => child.once("exit", r)) : null;
    child.kill(signal);
    await exited;
  }

  /** Stops every node; a frozen one is resumed first so it can exit. */
  async stopAll(): Promise<void> {
    for (const node of [...NODES].reverse()) {
      await this.signal(node, "SIGCONT");
      await this.signal(node, "SIGKILL");
    }
  }

  /** Reads `node`'s store. Opened per call: the daemon keeps writing. */
  private read<T>(node: NodeId, fn: (db: DatabaseSync) => T): T | undefined {
    const path = join(this.dataDir(node), "cue.db");
    if (!existsSync(path)) return undefined;
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  job(node: NodeId, id: string): Job | undefined {
    return this.read(node, (db) => {
      const row = db.prepare("SELECT id, status, attempt, node, pool FROM jobs WHERE id = ?").get(id);
      return row === undefined ? undefined : { id: String(row["id"]), status: String(row["status"]), attempt: Number(row["attempt"]), node: nullable(row["node"]), pool: nullable(row["pool"]) };
    });
  }

  events(node: NodeId, id: string): Event[] {
    return (
      this.read(node, (db) =>
        db
          .prepare("SELECT type, at, data FROM events WHERE job_id = ? ORDER BY at, seq")
          .all(id)
          .map((r) => ({ type: String(r["type"]), at: String(r["at"]), data: object(JSON.parse(String(r["data"]))) })),
      ) ?? []
    );
  }

  /** `cue` against `via`. */
  cue(args: readonly string[], via: NodeId = "hub", input?: string): Promise<Run> {
    return runCue(args, this.env(via), input);
  }

  /** Submits through `via`'s gateway, retrying until the hub grants it. */
  async submit(spec: { prompt: string; labels: readonly string[] }, via: NodeId = "hub"): Promise<string> {
    const until = Date.now() + 20_000;
    for (;;) {
      const r = await this.cue(["submit"], via, JSON.stringify(spec));
      if (r.code === 0) return r.stdout.trim();
      if (Date.now() > until) throw new Error(`submit failed: ${r.stderr}`);
      await new Promise((res) => setTimeout(res, 300));
    }
  }
}

function nullable(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function object(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v)) : {};
}

/** Polls `fn` until it returns a value other than `undefined`. */
export async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** True while any process in the group exists. */
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}
