import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lockDataDir } from "@cue/daemon";

describe("data dir lock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-lock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("admits one holder at a time and frees the dir on release", () => {
    const release = lockDataDir(dir);
    expect(readFileSync(join(dir, "cued.lock"), "utf8")).toMatch(new RegExp(`^${process.pid} `));
    expect(() => lockDataDir(dir)).toThrow(/in use by another cued \(pid \d+\)/);
    release();
    expect(existsSync(join(dir, "cued.lock"))).toBe(false);
    lockDataDir(dir)();
  });

  it("takes over a lock left by a process that is gone", () => {
    // Pid 2^22 + 1 is above Linux's pid_max, so no process has it.
    writeFileSync(join(dir, "cued.lock"), "4194305 0 x");
    const release = lockDataDir(dir);
    expect(readFileSync(join(dir, "cued.lock"), "utf8")).toMatch(new RegExp(`^${process.pid} `));
    release();
  });

  it("release leaves alone a lock that another holder wrote since", () => {
    const release = lockDataDir(dir);
    writeFileSync(join(dir, "cued.lock"), "4194305 0 someone-else");
    release();
    expect(readFileSync(join(dir, "cued.lock"), "utf8")).toBe("4194305 0 someone-else");
  });
});
