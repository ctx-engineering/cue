import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

/** One file `cue setup` creates, changes or deletes. `after: null` deletes it. */
export interface FileChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
  /** What changes, for the report: "SessionStart and SessionEnd hooks; 6 permission rules". */
  readonly summary: string;
}

export type Scope = "user" | "project" | "local";
export const SCOPES: readonly Scope[] = ["user", "project", "local"];

/** What an installer gets: everything it reads from the outside world. */
export interface SetupContext {
  readonly scope: Scope;
  /** Repository root (or the folder setup was pointed at) for project and local scope. */
  readonly root: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly remove: boolean;
  readonly force: boolean;
  /** How hooks invoke cue: `cue` when it is on PATH. */
  readonly cueCommand: string;
  /** The user named this installer (`--harness`); otherwise one whose agent is missing skips itself. */
  readonly explicit: boolean;
}

export interface SetupPlan {
  readonly changes: readonly FileChange[];
  readonly warnings: readonly string[];
  /** Lines for the user after applying: what to do next. */
  readonly notes: readonly string[];
  /** Why the installer did nothing (its agent is not on this machine); printed instead of the changes. */
  readonly skipped?: string;
}

/**
 * One coding agent `cue setup` knows how to configure. `plan` only reads files;
 * applying is shared, so `--dry-run` and tests never write anything.
 */
export interface HarnessInstaller {
  readonly id: string;
  readonly label: string;
  plan(ctx: SetupContext): SetupPlan;
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
}

/** Writes each change atomically (temp file, then rename); deletes when `after` is null. */
export function applyChanges(changes: readonly FileChange[]): void {
  for (const c of changes) {
    if (c.after === null) {
      rmSync(c.path, { force: true });
      continue;
    }
    mkdirSync(dirname(c.path), { recursive: true });
    const tmp = `${c.path}.cue-setup-${process.pid}.tmp`;
    writeFileSync(tmp, c.after);
    renameSync(tmp, c.path);
  }
}

/** The nearest ancestor of `dir` holding `.git`, else `dir` itself. */
export function findRoot(dir: string): string {
  const start = resolve(dir);
  for (let d = start; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
    if (dirname(d) === d) return start;
  }
}

/** True when an executable `name` is on PATH. */
export function onPath(name: string, env: Readonly<Record<string, string | undefined>>): boolean {
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "") continue;
    try {
      const st = statSync(join(dir, name));
      if (st.isFile() && (st.mode & 0o111) !== 0) return true;
    } catch {
      // not here
    }
  }
  return false;
}
