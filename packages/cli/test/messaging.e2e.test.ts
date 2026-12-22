import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildAll, CUE, fakeClaude, runCue, startDaemon, waitFor, type Daemon, type Run } from "./support.js";

describe("cue agent messaging against a real cued", () => {
  let daemon: Daemon;
  let env: NodeJS.ProcessEnv;
  let dir: string;
  const children: ChildProcess[] = [];
  const cue = (args: string[], extra: NodeJS.ProcessEnv = {}, input?: string): Promise<Run> => runCue(args, { ...env, ...extra }, input);

  beforeAll(async () => {
    buildAll();
    daemon = await startDaemon("cue-msg-");
    env = daemon.env;
    dir = mkdtempSync(join(tmpdir(), "cue-claude-"));
  }, 120_000);

  afterAll(async () => {
    for (const c of children) c.kill();
    await daemon?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("delivers to an attached session and keeps unacked messages in the inbox", async () => {
    // The socket is announced just after "up;", so wait for it rather than race it.
    await waitFor(() => (/agent messaging on .*agent\.sock/.test(daemon.log()) ? true : undefined), 10_000, "agent socket");
    const attach = spawn(process.execPath, [CUE, "attach", "bee"], { env });
    children.push(attach);
    let out = "";
    let err = "";
    attach.stdout.on("data", (d: Buffer) => (out += d.toString()));
    attach.stderr.on("data", (d: Buffer) => (err += d.toString()));
    await waitFor(() => (err.includes("attached as cli-test-node/bee") ? true : undefined), 10_000, "attach");

    const sent = await cue(["send", "cli-test-node/bee", "hello", "bee"]);
    expect(sent.stderr).toBe("");
    const id = sent.stdout.split(" ")[0] ?? "";
    expect(id).toMatch(/^msg-\d{8}-[0-9a-f]{10}$/);
    await waitFor(() => (out.includes("hello bee") ? true : undefined), 5000, "push");
    expect(out).toContain(`[cue ${id} from client cli-test-node, no reply address]\nhello bee`);

    const agents = await cue(["agents"]);
    expect(agents.stdout).toMatch(/cli-test-node\/bee\s+online/);
    const inbox = await cue(["inbox", "--agent", "cli-test-node/bee"]);
    expect(inbox.stdout).toContain(id);
    expect(inbox.stdout).toContain(`cue ack ${id}`);
    expect((await cue(["ack", id, "--agent", "cli-test-node/bee"])).stdout).toBe("acked 1\n");
    expect((await cue(["inbox", "--agent", "cli-test-node/bee"])).stdout).toBe("no unacked messages\n");
  });

  it("registers a Claude Code session from its hook and acks on the transcript's enqueue line", async () => {
    const claude = fakeClaude(dir);
    const envFile = join(dir, "env");
    writeFileSync(envFile, "");
    const hookEnv = { CLAUDE_CODE_MESSAGING_SOCKET: claude.socket, CLAUDE_CODE_MESSAGING_TOKEN: "tok", CLAUDE_ENV_FILE: envFile, CLAUDE_CONFIG_DIR: join(dir, "none") };
    const hookInput = (over: Record<string, string> = {}) =>
      JSON.stringify({ session_id: "sess-1", transcript_path: claude.transcript, cwd: "/work/planner", source: "startup", hook_event_name: "SessionStart", ...over });

    const start = await cue(["claude-hook", "session-start"], hookEnv, hookInput());
    expect(start.code).toBe(0);
    expect(start.stdout).toContain("this session is the agent cli-test-node/planner.");
    expect(readFileSync(envFile, "utf8")).toBe(`export CUE_SESSION_ID="sess-1"\nexport CUE_TRANSCRIPT_PATH=${JSON.stringify(claude.transcript)}\nunset CODEX_THREAD_ID CODEX_SESSION_ID\n`);

    const sent = await cue(["send", "cli-test-node/planner", "please review"]);
    const id = sent.stdout.split(" ")[0] ?? "";
    await waitFor(() => (claude.received.length > 0 ? true : undefined), 5000, "socket write");
    expect(claude.received[0]).toContain("please review");
    const status = await waitFor(async () => {
      const r = await cue(["sent", "--json"]);
      const m = z.array(z.looseObject({ id: z.string(), status: z.string() })).parse(JSON.parse(r.stdout)).find((x) => x.id === id);
      return m?.status === "acked" ? m : undefined;
    }, 5000, "ack");
    expect(status.status).toBe("acked");

    // Inside the session: CUE_SESSION_ID makes it the sender, and a rename keeps the old alias.
    const inSession = { CUE_SESSION_ID: "sess-1" };
    expect((await cue(["name", "lead"], inSession)).stdout).toBe("cli-test-node/lead (also cli-test-node/planner)\n");
    expect((await cue(["name"], inSession)).stdout).toBe("cli-test-node/lead (also cli-test-node/planner)\n");
    await cue(["send", "cli-test-node/planner", "to the old name"]);
    await waitFor(() => (claude.received.some((t) => t.includes("to the old name")) ? true : undefined), 5000, "old alias");

    // /clear: same process, new session id, same agent.
    await cue(["claude-hook", "session-end"], hookEnv, JSON.stringify({ session_id: "sess-1", transcript_path: claude.transcript, cwd: "/work/planner", reason: "clear" }));
    const cleared = await cue(["claude-hook", "session-start"], hookEnv, hookInput({ session_id: "sess-2", source: "clear" }));
    expect(cleared.stdout).toContain("this session is the agent cli-test-node/lead");
    expect((await cue(["name"], { CUE_SESSION_ID: "sess-2" })).stdout).toBe("cli-test-node/lead (also cli-test-node/planner)\n");
    await cue(["send", "cli-test-node/lead", "after clear"]);
    await waitFor(() => (claude.received.some((t) => t.includes("after clear")) ? true : undefined), 5000, "after clear");
    await new Promise((r) => setTimeout(r, 500));
    expect(claude.received.filter((t) => t.includes("after clear"))).toHaveLength(1);

    // Exit: the agent goes offline; messages wait.
    await cue(["claude-hook", "session-end"], hookEnv, JSON.stringify({ session_id: "sess-2", transcript_path: claude.transcript, cwd: "/work/planner", reason: "prompt_input_exit" }));
    expect((await cue(["agents"])).stdout).toMatch(/cli-test-node\/lead\s+offline/);
    const later = await cue(["send", "cli-test-node/lead", "while you were away"]);
    expect(later.stdout).toContain("(offline: delivered when its session is back)");
    claude.server.close();
  });

  it("says messaging is off instead of failing when no cued serves the socket", async () => {
    const r = await cue(["claude-hook", "session-start"], { CUE_AGENT_SOCKET: join(dir, "nothing.sock"), CLAUDE_CODE_MESSAGING_SOCKET: join(dir, "1.sock"), CLAUDE_CODE_MESSAGING_TOKEN: "t" }, JSON.stringify({ session_id: "x", transcript_path: "/t", cwd: "/w" }));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("cue messaging is off for this session: no cued serves");
  });
});
