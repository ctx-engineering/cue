import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildAll, CUE, fakeClaude, runCue, startDaemon, waitFor, type Daemon, type Run } from "./support.js";

const Agents = z.array(z.looseObject({ primary: z.string().nullable(), online: z.boolean() }));
const Sent = z.array(z.looseObject({ id: z.string(), status: z.string(), fromAlias: z.string().nullable() }));
const SavedFile = z.object({ version: z.literal(1), sessions: z.array(z.looseObject({ sessionId: z.string() })) });

/**
 * Agent sessions across cued restarts: cued restores the sessions it saved, a
 * session it lost reconnects itself (the UserPromptSubmit hook, or any cue
 * command from the session), and `cue attach` re-attaches.
 */
describe("agent sessions survive a cued restart", () => {
  let daemon: Daemon;
  let env: NodeJS.ProcessEnv;
  const children: ChildProcess[] = [];
  const cue = (args: string[], extra: NodeJS.ProcessEnv = {}, input?: string): Promise<Run> => runCue(args, { ...env, ...extra }, input);
  const savedPath = () => join(daemon.dir, "data", "agent-sessions.json");
  const saved = () => SavedFile.parse(JSON.parse(readFileSync(savedPath(), "utf8"))).sessions.map((s) => s.sessionId);
  const online = async (alias: string) => Agents.parse(JSON.parse((await cue(["agents", "--json"])).stdout)).find((a) => a.primary === alias)?.online;
  const socketUp = () => waitFor(() => (/agent messaging on .*agent\.sock/.test(daemon.log()) ? true : undefined), 10_000, "agent socket");

  /** A fake Claude Code session in its own folder, registered through the SessionStart hook. */
  async function session(name: string, sessionId: string, pid = process.pid) {
    const dir = join(daemon.dir, name);
    mkdirSync(dir, { recursive: true });
    const claude = fakeClaude(dir, pid);
    const envFile = join(dir, "env");
    writeFileSync(envFile, "");
    const hookEnv = { CLAUDE_CODE_MESSAGING_SOCKET: claude.socket, CLAUDE_CODE_MESSAGING_TOKEN: "tok", CLAUDE_ENV_FILE: envFile, CLAUDE_CONFIG_DIR: join(dir, "claude") };
    const hookInput = (event: string) => JSON.stringify({ session_id: sessionId, transcript_path: claude.transcript, cwd: `/work/${name}`, hook_event_name: event, source: "startup" });
    const start = await cue(["claude-hook", "session-start"], hookEnv, hookInput("SessionStart"));
    return { claude, hookEnv, hookInput, start, alias: `cli-test-node/${name}` };
  }

  async function delivered(claude: { received: string[] }, alias: string, text: string): Promise<void> {
    const sent = await cue(["send", alias, text]);
    expect(sent.code).toBe(0);
    await waitFor(() => (claude.received.some((t) => t.includes(text)) ? true : undefined), 5000, `delivery of "${text}"`);
  }

  beforeAll(async () => {
    buildAll();
    daemon = await startDaemon("cue-restart-");
    env = daemon.env;
    await socketUp();
  }, 120_000);

  afterAll(async () => {
    for (const c of children) c.kill();
    await daemon?.stop();
  });

  it("restores a registered session after a restart, without any call from it", async () => {
    const s = await session("keeper", "sess-keep");
    expect(s.start.stdout).toContain("this session is the agent cli-test-node/keeper.");
    expect(saved()).toEqual(["sess-keep"]);
    // The file holds messaging tokens: only cued's user may read it.
    expect(statSync(savedPath()).mode & 0o777).toBe(0o600);

    // SIGTERM must leave the saved list as it was.
    await daemon.restart(() => {
      expect(saved()).toEqual(["sess-keep"]);
    });
    await socketUp();
    expect(daemon.log()).toContain("restored 1 of 1 saved session(s)");
    expect(await online(s.alias)).toBe(true);
    await delivered(s.claude, s.alias, "after the restart");
    expect(saved()).toEqual(["sess-keep"]);
    s.claude.server.close();
    await cue(["claude-hook", "session-end"], s.hookEnv, JSON.stringify({ session_id: "sess-keep", transcript_path: s.claude.transcript, cwd: "/work/keeper", reason: "prompt_input_exit" }));
    expect(saved()).toEqual([]);
  });

  it("does not restore a session whose process exited while cued was down, and forgets it", async () => {
    const s = await session("ghost", "sess-ghost");
    expect(saved()).toContain("sess-ghost");
    // A process that has exited: its pid names the saved session's socket.
    const dead = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout.trim());
    await daemon.restart(() => {
      const file = z.object({ version: z.number(), sessions: z.array(z.looseObject({ spec: z.looseObject({ pid: z.number(), socketPath: z.string() }) })) }).parse(JSON.parse(readFileSync(savedPath(), "utf8")));
      for (const r of file.sessions) {
        r.spec.pid = deadPid;
        r.spec.socketPath = join(daemon.dir, "ghost", `${deadPid}.sock`);
      }
      writeFileSync(savedPath(), JSON.stringify(file));
    });
    await socketUp();
    expect(daemon.log()).toMatch(new RegExp(`not restoring session sess-ghost: process ${deadPid} has exited`));
    expect(await online(s.alias)).toBe(false);
    expect(saved()).toEqual([]);
    s.claude.server.close();
  });

  it("a session cued lost reconnects on its next prompt (UserPromptSubmit), silently when nothing was lost", async () => {
    const s = await session("prompter", "sess-prompt");
    await daemon.restart(() => unlinkSync(savedPath()));
    await socketUp();
    expect(await online(s.alias)).toBe(false);

    const first = await cue(["claude-hook", "ensure"], s.hookEnv, s.hookInput("UserPromptSubmit"));
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("cue messaging: reconnected this session as cli-test-node/prompter.\n");
    const again = await cue(["claude-hook", "ensure"], s.hookEnv, s.hookInput("UserPromptSubmit"));
    expect(again.stdout).toBe("");
    expect(again.stderr).toBe("");
    await delivered(s.claude, s.alias, "after ensure");

    // Without a cued, the hook says nothing at all: it runs before every prompt.
    const none = await cue(["claude-hook", "ensure"], { ...s.hookEnv, CUE_AGENT_SOCKET: join(daemon.dir, "nothing.sock"), CUE_SEEDS: "127.0.0.1:1" }, s.hookInput("UserPromptSubmit"));
    expect(none).toMatchObject({ code: 0, stdout: "", stderr: "" });
    s.claude.server.close();
  });

  it("a cue command from a session cued lost reconnects it and runs as that session", async () => {
    const s = await session("sender", "sess-send");
    const exported = readFileSync(join(daemon.dir, "sender", "env"), "utf8");
    expect(exported).toContain('export CUE_SESSION_ID="sess-send"');
    expect(exported).toContain(`export CUE_TRANSCRIPT_PATH=${JSON.stringify(s.claude.transcript)}`);
    await daemon.restart(() => unlinkSync(savedPath()));
    await socketUp();
    expect(await online(s.alias)).toBe(false);

    const inSession = { ...s.hookEnv, CUE_SESSION_ID: "sess-send", CUE_TRANSCRIPT_PATH: s.claude.transcript };
    const sent = await cue(["send", "cli-test-node/nobody-yet", "hello"], inSession);
    // The alias does not exist, but the error proves the call ran: the session is back.
    expect(sent.stderr).not.toMatch(/not registered/);
    expect(await online(s.alias)).toBe(true);
    const named = await cue(["name"], inSession);
    expect(named.stdout).toBe("cli-test-node/sender\n");
    s.claude.server.close();
  });

  it("a session that started while cued was down reconnects once cued runs", async () => {
    let s: Awaited<ReturnType<typeof session>> | null = null;
    await daemon.restart(async () => {
      s = await session("early", "sess-early");
    });
    if (s === null) throw new Error("no session");
    const early: Awaited<ReturnType<typeof session>> = s;
    expect(early.start.stdout).toContain("no cued serves");
    // The exports were written anyway, so the session's commands can reconnect it later.
    expect(readFileSync(join(daemon.dir, "early", "env"), "utf8")).toContain('export CUE_SESSION_ID="sess-early"');
    await socketUp();
    const r = await cue(["claude-hook", "ensure"], early.hookEnv, early.hookInput("UserPromptSubmit"));
    expect(r.stdout).toBe("cue messaging: reconnected this session as cli-test-node/early.\n");
    await delivered(early.claude, early.alias, "hello early");
    early.claude.server.close();
  });

  it("cue attach re-attaches after a restart and keeps receiving", async () => {
    const attach = spawn(process.execPath, [CUE, "attach", "watcher"], { env });
    children.push(attach);
    let out = "";
    let err = "";
    attach.stdout.on("data", (d: Buffer) => (out += d.toString()));
    attach.stderr.on("data", (d: Buffer) => (err += d.toString()));
    await waitFor(() => (err.includes("attached as cli-test-node/watcher") ? true : undefined), 10_000, "attach");

    await daemon.restart();
    await socketUp();
    await waitFor(() => (err.includes("reconnected as cli-test-node/watcher") ? true : undefined), 20_000, "re-attach");
    expect(attach.exitCode).toBeNull();
    await cue(["send", "cli-test-node/watcher", "still there?"]);
    await waitFor(() => (out.includes("still there?") ? true : undefined), 5000, "message after re-attach");
    const sent = Sent.parse(JSON.parse((await cue(["sent", "--json"])).stdout));
    expect(sent.length).toBeGreaterThan(0);
  });
});
