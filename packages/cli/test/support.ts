import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Helpers for running the built `cued` and `cue` binaries against each other. */
export const root = fileURLToPath(new URL("../../..", import.meta.url));
export const CUED = join(root, "packages/daemon/dist/cued.js");
export const CUE = join(root, "packages/cli/dist/cue.js");
export const FAKE = join(root, "packages/daemon/test/fixtures/fake-harness.mjs");
export const COOKIE = "test-cookie-0123456789abcdef";

export interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function buildAll(): void {
  execFileSync("npx", ["tsc", "-b", "packages/core", "packages/store", "packages/harness", "packages/router", "packages/daemon", "packages/cli"], {
    cwd: root,
    stdio: "inherit",
  });
}

export function runCue(args: readonly string[], env: NodeJS.ProcessEnv, input?: string): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [CUE, ...args], { env, timeout: 30_000 }, (err, stdout, stderr) => {
      const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin?.end(input);
  });
}

export interface Daemon {
  readonly dir: string;
  /** Environment for `cue` pointing at this daemon. */
  readonly env: NodeJS.ProcessEnv;
  log(): string;
  /**
   * Stops cued with SIGTERM (as systemd and launchd do), runs `between` while it is down,
   * and starts it again on the same config and data. `log()` then covers the new run only.
   */
  restart(between?: () => void | Promise<void>): Promise<void>;
  stop(): Promise<void>;
}

/** Starts `cued` with one fake-harness pool plus `extraYaml` lines, in a fresh temp dir. */
export async function startDaemon(prefix: string, extraYaml: (dir: string) => readonly string[] = () => []): Promise<Daemon> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Test files run in parallel, so each picks ports from its own range, all below Linux's
  // ephemeral range (32768+): libeam-cluster 20000-23999, multihost 24000-27999, the failures
  // suite (cluster.ts) 28000-29999, and daemons started here 30000-32699.
  const port = 30000 + 3 * Math.floor(Math.random() * 900);
  const extra = extraYaml(dir);
  writeFileSync(
    join(dir, "cue.yaml"),
    [
      `dataDir: ${join(dir, "data")}`,
      "node: { id: cli-test-node, port: " + port + ", bindAddress: 127.0.0.1, gossipIntervalMs: 100 }",
      "limits: { tickMs: 50 }",
      "pools:",
      `  - { harness: claude, account: a, bin: [${JSON.stringify(process.execPath)}, ${JSON.stringify(FAKE)}] }`,
      ...extra,
      // Never the real ~/.cue/agent.sock: each daemon gets its own.
      ...(extra.some((l) => l.startsWith("messaging:")) ? [] : [`messaging: { socket: ${join(dir, "agent.sock")} }`]),
      "",
    ].join("\n"),
  );
  // A Claude Code or Codex session running the tests exports its own session id; keep it out.
  const { CUE_SESSION_ID: _outer, CODEX_THREAD_ID: _thread, CUE_CODEX_BIN: _bin, CODEX_HOME: _home, ...inherited } = process.env;
  const env: NodeJS.ProcessEnv = { ...inherited, CUE_COOKIE: COOKIE, CUE_SEEDS: `127.0.0.1:${port + 2}`, CUE_REQUESTER: "cli-tester", CUE_AGENT_SOCKET: join(dir, "agent.sock") };
  let log = "";
  let daemon: ChildProcess;
  const boot = async () => {
    log = "";
    daemon = spawn(process.execPath, [CUED, join(dir, "cue.yaml")], { env, stdio: ["ignore", "ignore", "pipe"] });
    daemon.stderr?.on("data", (d: Buffer) => {
      log += d.toString();
    });
    const until = Date.now() + 15_000;
    while (!log.includes("up;")) {
      if (Date.now() > until || daemon.exitCode !== null) throw new Error(`cued did not start: ${log}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const halt = async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise((r) => daemon.once("exit", r));
      daemon.kill("SIGTERM");
      await exited;
    }
  };
  await boot();
  return {
    dir,
    env,
    log: () => log,
    async restart(between) {
      await halt();
      await between?.();
      await boot();
    },
    async stop() {
      await halt();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * A stand-in for a Claude Code session: a Unix socket named `<pid>.sock` (this
 * test process is the "Claude" pid) that takes the auth and user lines and, like
 * Claude Code, writes a queue-operation enqueue line to the transcript.
 */
export function fakeClaude(dir: string, pid: number = process.pid): { socket: string; transcript: string; received: string[]; server: Server } {
  const socket = join(dir, `${pid}.sock`);
  const transcript = join(dir, "transcript.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "system", subtype: "init" })}\n`);
  const received: string[] = [];
  const server = createServer((conn) => {
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (d: string) => {
      buf += d;
    });
    conn.on("end", () => {
      const [auth, user] = buf.trim().split("\n").map((l) => JSON.parse(l));
      if (auth.type !== "auth" || auth.token !== "tok") return;
      const text: string = user.message.content;
      received.push(text);
      appendFileSync(transcript, `${JSON.stringify({ type: "queue-operation", operation: "enqueue", content: text })}\n`);
    });
  });
  server.listen(socket);
  return { socket, transcript, received, server };
}

const Queued = z.object({ thread: z.string(), message: z.string() });

/**
 * A fake Codex for the codex sink: a `codex` script that records `codex queue`
 * calls (and fails like Codex for an unknown thread), plus a Codex home whose
 * threads are rollout files with a `session_meta` first line.
 */
export function fakeCodex(dir: string): { bin: string; home: string; queued: () => { thread: string; message: string }[]; thread(id: string, source?: "cli" | "exec"): string } {
  const bin = join(dir, "codex");
  const log = join(dir, "queued.jsonl");
  const home = join(dir, "codex-home");
  writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
const a = process.argv.slice(2);
const at = (f) => a[a.indexOf(f) + 1];
if (a[0] !== "queue") process.exit(2);
const thread = at("--thread");
const dir = require("node:path").join(process.env.CODEX_HOME, "sessions");
const known = fs.readdirSync(dir, { recursive: true }).some((f) => String(f).endsWith("-" + thread + ".jsonl"));
if (!known) { process.stderr.write("Error: failed to queue session message: thread/queue/add failed: failed to read thread: invalid thread-store request: no rollout found for thread id " + thread + "\\n"); process.exit(1); }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ thread, message: at("--message") }) + "\\n");
process.stdout.write("Queued message for thread " + thread + ".\\n");
`,
    { mode: 0o755 },
  );
  return {
    bin,
    home,
    queued: () => {
      let text = "";
      try {
        text = readFileSync(log, "utf8");
      } catch {
        return [];
      }
      return text
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => Queued.parse(JSON.parse(l)));
    },
    thread(id, source = "cli") {
      const day = join(home, "sessions", "2026", "12", "22");
      mkdirSync(day, { recursive: true });
      const file = join(day, `rollout-2026-12-22T10-00-00-${id}.jsonl`);
      writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id, source, originator: source === "exec" ? "codex_exec" : "codex-tui" } })}\n`);
      return file;
    },
  };
}
