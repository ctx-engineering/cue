import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/**
 * What cue needs to know about the Codex CLI on this machine: its home, the
 * native binary that runs `codex queue`, and a thread's rollout file. Codex
 * 0.179 keeps threads in `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
 */

type Env = Readonly<Record<string, string | undefined>>;

export function codexHome(env: Env): string {
  const home = env["CODEX_HOME"];
  return home !== undefined && home !== "" ? home : join(env["HOME"] ?? homedir(), ".codex");
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** True when the file starts with `#!`: the npm `codex` is a node script, which needs node on cued's PATH. */
function isScript(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(2);
    readSync(fd, buf, 0, 2, 0);
    return buf.toString("latin1") === "#!";
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** The native binary inside an npm install of `@openai/codex`: `node_modules/@openai/codex-<platform>/vendor/<target>/bin/codex`. */
function nativeInPackage(root: string): string | null {
  const scope = join(root, "node_modules", "@openai");
  let platforms: string[];
  try {
    platforms = readdirSync(scope).filter((d) => d.startsWith("codex-"));
  } catch {
    return null;
  }
  for (const platform of platforms) {
    const vendor = join(scope, platform, "vendor");
    let targets: string[];
    try {
      targets = readdirSync(vendor);
    } catch {
      continue;
    }
    for (const target of targets) {
      const bin = join(vendor, target, "bin", "codex");
      if (isFile(bin)) return bin;
    }
  }
  return null;
}

/**
 * The native Codex binary, as an absolute path, so cued can run `codex queue`
 * whatever its own PATH is: `CUE_CODEX_BIN`; else the npm package's native binary
 * (`CODEX_MANAGED_PACKAGE_ROOT`, which Codex sets, or the package behind `codex`
 * on PATH); else `codex` on PATH when it is a binary itself (Homebrew). `null`
 * when none is found.
 */
export function resolveCodexBin(env: Env): string | null {
  const explicit = env["CUE_CODEX_BIN"];
  if (explicit !== undefined && explicit !== "") return explicit;
  const managed = env["CODEX_MANAGED_PACKAGE_ROOT"];
  if (managed !== undefined && managed !== "") {
    const bin = nativeInPackage(managed);
    if (bin !== null) return bin;
  }
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "codex");
    if (!isFile(candidate)) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isScript(real)) return real;
    // npm: <root>/bin/codex.js
    const bin = nativeInPackage(dirname(dirname(real)));
    if (bin !== null) return bin;
  }
  return null;
}

/** The rollout file of a thread, newest day folders first; `null` when there is none. */
export function codexThreadFile(env: Env, threadId: string): string | null {
  const root = join(codexHome(env), "sessions");
  const suffix = `-${threadId}.jsonl`;
  const sortedDirs = (dir: string): string[] => {
    try {
      return readdirSync(dir).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of sortedDirs(root)) {
    for (const m of sortedDirs(join(root, y))) {
      for (const d of sortedDirs(join(root, y, m))) {
        const dir = join(root, y, m, d);
        const hit = sortedDirs(dir).find((f) => f.startsWith("rollout-") && f.endsWith(suffix));
        if (hit !== undefined) return join(dir, hit);
      }
    }
  }
  return null;
}

/**
 * False for a `codex exec` thread: exec never reads queued messages, so it must
 * not register as an agent. Read from the rollout's first line
 * (`session_meta.payload.source`: `exec` there, `cli` in the TUI). A file that
 * is missing or unreadable counts as interactive.
 */
export function codexInteractive(transcriptPath: string): boolean {
  if (!existsSync(transcriptPath)) return true;
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, "r");
    // The first line carries the base instructions, so it can be long.
    const buf = Buffer.alloc(512 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const nl = text.indexOf("\n");
    const first = nl < 0 ? text : text.slice(0, nl);
    const meta: unknown = JSON.parse(first);
    if (typeof meta !== "object" || meta === null || !("payload" in meta)) return true;
    const payload = meta.payload;
    if (typeof payload !== "object" || payload === null || !("source" in payload)) return true;
    return payload.source !== "exec";
  } catch {
    return true;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
