import { describe, expect, it } from "vitest";
import { describeWait, formatStats, parseCommand } from "@ctx-engineering/cue";

describe("cli", () => {
  it("parses the verbs", () => {
    expect(parseCommand(["status", "job-20261119-abcdef", "--json"])).toEqual({ kind: "status", id: "job-20261119-abcdef", json: true });
    expect(parseCommand(["logs", "job-20261119-abcdef", "-n", "5"])).toEqual({ kind: "logs", id: "job-20261119-abcdef", lines: 5 });
    expect(parseCommand(["stats", "--json"])).toEqual({ kind: "stats", json: true });
    expect(parseCommand([])).toEqual({ kind: "help" });
    expect(parseCommand(["--version"])).toEqual({ kind: "version" });
    expect(parseCommand(["-v"])).toEqual({ kind: "version" });
    expect(parseCommand(["version"])).toEqual({ kind: "version" });
  });

  it("parses the messaging verbs", () => {
    expect(parseCommand(["send", "alice/rev", "hello", "there"])).toEqual({ kind: "send", to: "alice/rev", text: "hello there", replyTo: null });
    expect(parseCommand(["send", "rev", "-", "--reply-to", "alice/lead"])).toEqual({ kind: "send", to: "rev", text: null, replyTo: "alice/lead" });
    expect(parseCommand(["send"])).toEqual({ kind: "help" });
    expect(parseCommand(["inbox", "--all", "--agent", "alice/rev", "--json"])).toEqual({ kind: "inbox", all: true, agent: "alice/rev", limit: 100, json: true });
    expect(parseCommand(["ack", "msg-20261217-0a1b2c3d4e", "msg-20261217-0a1b2c3d4f"])).toEqual({ kind: "ack", ids: ["msg-20261217-0a1b2c3d4e", "msg-20261217-0a1b2c3d4f"], agent: null });
    expect(parseCommand(["ack"])).toEqual({ kind: "help" });
    expect(parseCommand(["name"])).toEqual({ kind: "name", name: null, release: null });
    expect(parseCommand(["name", "lead", "--release", "old"])).toEqual({ kind: "name", name: "lead", release: "old" });
    expect(parseCommand(["agents"])).toEqual({ kind: "agents", json: false });
    expect(parseCommand(["sent", "-n", "5"])).toEqual({ kind: "sent", limit: 5, json: false });
    expect(parseCommand(["attach", "bee", "--ack"])).toEqual({ kind: "attach", name: "bee", ack: true });
    expect(parseCommand(["claude-hook", "session-start"])).toEqual({ kind: "claude-hook", event: "session-start" });
    expect(parseCommand(["claude-hook", "nope"])).toEqual({ kind: "help" });
  });

  it("describes why a queued job waits", () => {
    expect(describeWait({ kind: "pool", pool: "claude:a", blocker: "paused", until: Date.parse("2026-11-22T15:00:00Z") })).toBe(
      "pool claude:a paused after a rate limit until 2026-11-22T15:00:00.000Z",
    );
    expect(describeWait({ kind: "pool", pool: "codex:default", blocker: "over-budget", until: null })).toBe("pool codex:default over its spend budget");
    expect(describeWait({ kind: "lane", lane: "team", blocker: "full" })).toBe("lane team at its concurrency limit");
    expect(describeWait({ kind: "queue", pool: "claude:a" })).toBe("pool claude:a has room; other jobs are ahead");
  });

  it("formats stats as tables", () => {
    const now = Date.parse("2026-11-22T12:00:00Z");
    const text = formatStats(
      {
        running: { "claude:a": ["job-20261122-aaaaaa"] },
        paused: { "claude:b": now + 60_000, "claude:c": now - 1 },
        budgets: { "claude:a": { spentUsd: 1.5, limitUsd: 2, exceeded: false } },
        lanes: { team: { active: 1, concurrency: 2, enabled: true } },
      },
      now,
    );
    expect(text).toContain("claude:a  1        -");
    expect(text).toContain("$1.50 / $2.00");
    expect(text).toMatch(/claude:b\s+0\s+until 2026-11-22T12:01:00.000Z/);
    expect(text).toMatch(/claude:c\s+0\s+-/);
    expect(text).toMatch(/team\s+1\s+2\s+yes/);
  });
});
