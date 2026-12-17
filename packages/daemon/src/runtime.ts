import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { poolKey, poolNode, type CueConfig, type JobId, type PoolConfig } from "@cue/core";
import type { HarnessAdapter } from "@cue/harness";
import type { HistoryStore, LeaseStore } from "@cue/store";
import type { Peers } from "./actors/cluster.js";
import type { MessagingService } from "./messaging/service.js";
import type { HookRunner } from "./hooks.js";
import type { Notify } from "./notify.js";
import type { ProcessController } from "./process.js";

/** Everything the actors share. Built once by {@link startCued}; actors receive it as a spawn arg. */
export interface Runtime {
  readonly config: CueConfig;
  /** This node's copy of the history: reads, events and audit. */
  readonly store: HistoryStore;
  /** Lease and job-state changes, granted by the lease authority. */
  readonly leases: LeaseStore;
  readonly adapters: ReadonlyMap<string, HarnessAdapter>;
  readonly processes: ProcessController;
  readonly hooks: HookRunner;
  /** Delivers `notify` entries for a finished job (best effort, never rejects). */
  readonly notify: Notify;
  /** Lease owner for this node (its `node.id`). Stable across restarts so a restarted daemon adopts its own jobs. */
  readonly owner: string;
  /** Pools this node runs (bound to its `node.id`). `config.pools` lists every pool in the cluster. */
  readonly pools: ReadonlyMap<string, PoolConfig>;
  /** `node.id` of the lease authority; equal to `owner` on the hub and on a single node. */
  readonly hub: string;
  /** Other daemons and their actors. */
  readonly peers: Peers;
  /** Base environment for harness processes (default: the daemon's own). */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  /** Grace between SIGTERM and SIGKILL when stopping a harness. */
  readonly killGraceMs: number;
  readonly now: () => number;
  /** Agent messaging; `null` when it is off or has no client to act as. */
  readonly messaging: MessagingService | null;
}

/** The pools `config.node.id` runs, by pool key. */
export function poolMap(config: CueConfig): Map<string, PoolConfig> {
  return new Map(config.pools.filter((p) => poolNode(config, p) === config.node.id).map((p) => [poolKey(p), p]));
}

/** Per-job files: `<dataDir>/jobs/<id>/{job.json,stdout,stderr,exit-code,result.json}`. */
export interface JobPaths {
  readonly dir: string;
  readonly jobJson: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: string;
  readonly resultJson: string;
}

export function jobPaths(dataDir: string, id: JobId): JobPaths {
  const dir = join(dataDir, "jobs", id);
  return {
    dir,
    jobJson: join(dir, "job.json"),
    stdout: join(dir, "stdout"),
    stderr: join(dir, "stderr"),
    exitCode: join(dir, "exit-code"),
    resultJson: join(dir, "result.json"),
  };
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Last `n` lines of a file, or `[]` if it doesn't exist. */
export function lastLines(path: string, n: number): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return n <= 0 ? [] : lines.slice(-n);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
