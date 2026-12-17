import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** True while a process with this pid exists (EPERM: it exists under another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

/**
 * Claims `<dataDir>/cued.lock` for this process, so two daemons never share a
 * data dir. A lock left by a process that is gone (a crash) is taken over.
 * Returns the release function; release only removes a lock this call wrote.
 */
export function lockDataDir(dataDir: string): () => void {
  const path = join(dataDir, "cued.lock");
  const token = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  for (let tries = 0; tries < 3; tries++) {
    try {
      writeFileSync(path, token, { flag: "wx" });
      return () => {
        try {
          if (readFileSync(path, "utf8") === token) rmSync(path, { force: true });
        } catch {
          // already gone
        }
      };
    } catch (err) {
      if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
    }
    let held = "";
    try {
      held = readFileSync(path, "utf8");
    } catch {
      continue; // released between our two calls
    }
    const pid = Number.parseInt(held.split(" ")[0] ?? "", 10);
    if (Number.isFinite(pid) && alive(pid)) {
      throw new Error(`data dir ${dataDir} is in use by another cued (pid ${pid}); if none is running, remove ${path}`);
    }
    rmSync(path, { force: true });
  }
  throw new Error(`could not lock data dir ${dataDir}`);
}
