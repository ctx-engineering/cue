import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionsFile, unrestorableReason, type SessionRecord } from "@cue/daemon";

const record = (sessionId: string): SessionRecord => ({
  sessionId,
  cwd: "/work",
  spec: { kind: "claude", pid: 4242, socketPath: "/tmp/4242.sock", token: "secret", transcriptPath: "/tmp/t.jsonl", sessionId, procStart: "123" },
});

describe("the saved session list", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-sessions-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("round-trips records in a file only its owner can read", () => {
    const file = sessionsFile(join(dir, "agent-sessions.json"));
    expect(file.load()).toEqual({ records: [], problems: [] });
    file.save([record("a"), record("b")]);
    expect(file.load()).toEqual({ records: [record("a"), record("b")], problems: [] });
    expect(statSync(file.path).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file.path}.tmp`)).toBe(false);
  });

  it("never inherits the mode of a temp file left by a crash", () => {
    const file = sessionsFile(join(dir, "agent-sessions.json"));
    writeFileSync(`${file.path}.tmp`, "stale");
    chmodSync(`${file.path}.tmp`, 0o644);
    file.save([record("a")]);
    expect(statSync(file.path).mode & 0o777).toBe(0o600);
  });

  it("starts empty on a corrupt or unknown file, and skips malformed records", () => {
    const path = join(dir, "agent-sessions.json");
    const file = sessionsFile(path);
    writeFileSync(path, "{not json");
    expect(file.load().records).toEqual([]);
    expect(file.load().problems[0]).toMatch(/is not JSON/);
    writeFileSync(path, JSON.stringify({ version: 9, sessions: [] }));
    expect(file.load().problems[0]).toMatch(/unknown format/);
    writeFileSync(path, JSON.stringify({ version: 1, sessions: [record("ok"), { sessionId: "bad" }] }));
    const loaded = file.load();
    expect(loaded.records.map((r) => r.sessionId)).toEqual(["ok"]);
    expect(loaded.problems).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toContain("bad");
  });

  it("restores only the same live Claude process: pid, session and start time must match", () => {
    const socketPath = join(dir, `${process.pid}.sock`);
    writeFileSync(socketPath, "");
    const registryPath = join(dir, `${process.pid}.json`);
    const spec = { kind: "claude" as const, pid: process.pid, socketPath, token: "t", transcriptPath: "/t", sessionId: "s1", registryPath, procStart: "100" };
    const registry = (over: Record<string, unknown>) => writeFileSync(registryPath, JSON.stringify({ pid: process.pid, sessionId: "s1", version: "2.1.353", procStart: "100", ...over }));

    registry({});
    expect(unrestorableReason(spec)).toBeNull();
    registry({ procStart: 200 });
    expect(unrestorableReason(spec)).toMatch(/belongs to a newer process/);
    registry({ sessionId: "s2" });
    expect(unrestorableReason(spec)).toMatch(/now runs session s2/);
    rmSync(registryPath);
    expect(unrestorableReason(spec)).toBeNull();
    rmSync(socketPath);
    expect(unrestorableReason(spec)).toMatch(/messaging socket .* is gone/);
    expect(unrestorableReason({ ...spec, pid: 999_999_999 })).toMatch(/has exited/);
  });
});
