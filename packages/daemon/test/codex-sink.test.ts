import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexText, codexUnrestorableReason, createCodexSink, CODEX_INLINE_LIMIT } from "@cue/daemon";
import { parseAgentId, parseMessageId } from "@cue/core";
import type { MessageRecord } from "@cue/store";

const message = (body: string): MessageRecord => ({
  id: parseMessageId("msg-20261222-0123456789"),
  at: "2026-12-22T10:00:00.000Z",
  fromClient: "n1",
  fromAgent: null,
  fromAlias: "n1/fox",
  toAgent: parseAgentId("agt-0123456789ab"),
  toAlias: "n1/otter",
  body,
  replyTo: null,
  status: "pending",
  deliveries: 0,
  deliveredAt: null,
  ackedAt: null,
});

describe("the Codex sink", () => {
  let dir: string;
  let bin: string;
  const spec = () => ({ kind: "codex" as const, threadId: "th-1", bin, codexHome: join(dir, "home"), transcriptPath: join(dir, "t.jsonl") });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-codex-sink-"));
    bin = join(dir, "codex");
    // Records its argv and CODEX_HOME; "th-gone" is a thread Codex does not know; "th-busy" fails otherwise.
    writeFileSync(
      bin,
      `#!${process.execPath}
const a = process.argv.slice(2);
require("node:fs").writeFileSync(${JSON.stringify(join(dir, "argv.json"))}, JSON.stringify({ a, home: process.env.CODEX_HOME }));
const t = a[a.indexOf("--thread") + 1];
if (t === "th-gone") { process.stderr.write("Error: ... no rollout found for thread id th-gone (code -32603)\\n"); process.exit(1); }
if (t === "th-busy") { process.stderr.write("Error: database is locked\\n"); process.exit(1); }
`,
      { mode: 0o755 },
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("acks once codex queue takes the message, with the session's Codex home", async () => {
    const sink = createCodexSink(spec(), { timeoutMs: 5000, activeMs: 60_000 });
    expect(await sink.deliver(message("hi"), "[cue x from n1/fox]\nhi")).toBe("acked");
    const seen = JSON.parse(readFileSync(join(dir, "argv.json"), "utf8"));
    expect(seen).toEqual({ a: ["queue", "--thread", "th-1", "--message", "[cue x from n1/fox]\nhi"], home: join(dir, "home") });
  });

  it("is gone for an unknown thread or a missing binary, and fails (to retry) otherwise", async () => {
    expect(await createCodexSink({ ...spec(), threadId: "th-gone" }, { timeoutMs: 5000, activeMs: 60_000 }).deliver(message("x"), "x")).toBe("gone");
    expect(await createCodexSink({ ...spec(), bin: join(dir, "nope") }, { timeoutMs: 5000, activeMs: 60_000 }).deliver(message("x"), "x")).toBe("gone");
    expect(await createCodexSink({ ...spec(), threadId: "th-busy" }, { timeoutMs: 5000, activeMs: 60_000 }).deliver(message("x"), "x")).toBe("failed");
  });

  it("stays alive for activeMs after its last user prompt", () => {
    let t = 1000;
    const sink = createCodexSink(spec(), { timeoutMs: 5000, activeMs: 100, now: () => t });
    t = 1099;
    expect(sink.alive()).toBe(true);
    sink.touch?.();
    t = 1150;
    expect(sink.alive()).toBe(true);
    t = 1198;
    expect(sink.alive()).toBe(true);
    t = 1199;
    expect(sink.alive()).toBe(false);
    sink.touch?.();
    sink.close();
    expect(sink.alive()).toBe(false);
  });

  it("puts a pointer to cue inbox in place of a message too long for one argument", () => {
    const small = codexText(message("hi"), "[cue m from n1/fox]\nhi");
    expect(small).toEqual({ text: "[cue m from n1/fox]\nhi", inline: true });
    const body = "x".repeat(CODEX_INLINE_LIMIT + 1);
    const big = codexText(message(body), `[cue msg-20261222-0123456789 from n1/fox]\n${body}`);
    expect(big.inline).toBe(false);
    expect(big.text).toBe(`[cue msg-20261222-0123456789 from n1/fox]\n(This message is ${body.length} bytes, too long to deliver inline. Read it with cue inbox, then cue ack msg-20261222-0123456789.)`);
  });

  it("is never restored after a cued restart", () => {
    expect(codexUnrestorableReason(spec())).toBe("Codex sessions reconnect on their next user prompt");
  });
});
