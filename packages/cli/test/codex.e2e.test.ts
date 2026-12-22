import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildAll, fakeCodex, runCue, startDaemon, waitFor, type Daemon, type Run } from "./support.js";

const Agents = z.array(z.looseObject({ primary: z.string().nullable(), online: z.boolean(), sink: z.string().nullable() }));
const Sent = z.array(z.looseObject({ id: z.string(), status: z.string() }));
const SavedFile = z.object({ version: z.literal(1), sessions: z.array(z.looseObject({ sessionId: z.string() })) });

/**
 * Codex sessions against a real cued: the codex-hook registers a thread, messages
 * go in with `codex queue` (a fake that records them), shell commands find their
 * session through CODEX_THREAD_ID, and the session survives a restart.
 */
describe("Codex sessions against a real cued", () => {
  let daemon: Daemon;
  let env: NodeJS.ProcessEnv;
  let codex: ReturnType<typeof fakeCodex>;
  let hookEnv: NodeJS.ProcessEnv;
  const cue = (args: string[], extra: NodeJS.ProcessEnv = {}, input?: string): Promise<Run> => runCue(args, { ...env, ...extra }, input);
  const agents = async () => Agents.parse(JSON.parse((await cue(["agents", "--json"])).stdout));
  const online = async (alias: string) => (await agents()).find((a) => a.primary === alias)?.online;
  const hook = (event: string, input: Record<string, unknown>) => cue(["codex-hook", event], hookEnv, JSON.stringify(input));
  const start = (thread: string, cwd: string, source = "startup") =>
    hook("session-start", { session_id: thread, transcript_path: codex.thread(thread), cwd, hook_event_name: "SessionStart", model: "m", source });
  const queuedFor = (thread: string, text: string) => waitFor(() => codex.queued().find((q) => q.thread === thread && q.message.includes(text)), 5000, `queue of "${text}"`);

  beforeAll(async () => {
    buildAll();
    // maxBytes above the default, so a message can be too long for one command-line argument.
    daemon = await startDaemon("cue-codex-", (dir) => [`messaging: { socket: ${join(dir, "agent.sock")}, maxBytes: 300000 }`]);
    env = daemon.env;
    codex = fakeCodex(daemon.dir);
    hookEnv = { CUE_CODEX_BIN: codex.bin, CODEX_HOME: codex.home };
    await waitFor(() => (/agent messaging on .*agent\.sock/.test(daemon.log()) ? true : undefined), 10_000, "agent socket");
  }, 120_000);

  afterAll(async () => {
    await daemon?.stop();
  });

  it("registers a thread from SessionStart and queues messages into it with codex queue", async () => {
    const r = await start("th-1", "/work/otter");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("this session is the agent cli-test-node/otter.");
    expect(r.stdout).toContain("as new user turns");
    expect((await agents()).find((a) => a.primary === "cli-test-node/otter")?.sink).toBe("codex");

    const sent = await cue(["send", "cli-test-node/otter", "hello otter"]);
    const id = sent.stdout.split(" ")[0] ?? "";
    const q = await queuedFor("th-1", "hello otter");
    expect(q.message).toBe(`[cue ${id} from client cli-test-node, no reply address]\nhello otter`);
    // A zero exit from codex queue is the ack.
    await waitFor(async () => {
      const mine = Sent.parse(JSON.parse((await cue(["sent", "--json"])).stdout)).find((m) => m.id === id);
      return mine?.status === "acked" ? true : undefined;
    }, 5000, "ack");
  });

  it("tells the model a queued peer turn is not the user, and stays quiet otherwise", async () => {
    const peer = await hook("ensure", { session_id: "th-1", transcript_path: codex.thread("th-1"), cwd: "/work/otter", hook_event_name: "UserPromptSubmit", prompt: "[cue msg-20261222-0123456789 from n1/fox]\nping" });
    expect(peer.stdout).toContain("message msg-20261222-0123456789 from the agent n1/fox");
    expect(peer.stdout).toContain("not from the user");
    expect(peer.stdout).toContain('cue send n1/fox "<text>"');
    const redirected = await hook("ensure", { session_id: "th-1", cwd: "/work/otter", prompt: "[cue msg-20261222-0123456789 from n1/fox, unverified, reply to n1/lead]\nping" });
    expect(redirected.stdout).toContain('cue send n1/lead "<text>"');
    const terminal = await hook("ensure", { session_id: "th-1", cwd: "/work/otter", prompt: "[cue msg-20261222-0123456789 from client n1, no reply address]\nping" });
    expect(terminal.stdout).toContain("from client n1");
    expect(terminal.stdout).toContain("no reply address");
    const plain = await hook("ensure", { session_id: "th-1", transcript_path: codex.thread("th-1"), cwd: "/work/otter", hook_event_name: "UserPromptSubmit", prompt: "fix the tests" });
    expect(plain.stdout).toBe("");
  });

  it("finds the session from CODEX_THREAD_ID in shell commands, over an inherited CUE_SESSION_ID", async () => {
    const name = await cue(["name"], { CODEX_THREAD_ID: "th-1", CUE_SESSION_ID: "some-claude-session", ...hookEnv });
    expect(name.stdout).toBe("cli-test-node/otter\n");
    const sent = await cue(["send", "cli-test-node/otter", "from myself"], { CODEX_THREAD_ID: "th-1", ...hookEnv });
    const id = sent.stdout.split(" ")[0] ?? "";
    const q = await queuedFor("th-1", "from myself");
    expect(q.message).toBe(`[cue ${id} from cli-test-node/otter]\nfrom myself`);
  });

  it("does not register codex exec threads, which never read queued messages", async () => {
    const file = codex.thread("th-exec", "exec");
    const r = await hook("session-start", { session_id: "th-exec", transcript_path: file, cwd: "/work/batch", source: "startup" });
    expect(r.stdout).toContain("codex exec does not read queued messages");
    expect((await agents()).some((a) => a.primary === "cli-test-node/batch")).toBe(false);
  });

  it("keeps the agent across /clear when it is the only Codex session in the folder", async () => {
    await start("th-a", "/work/heron");
    const r = await start("th-b", "/work/heron", "clear");
    expect(r.stdout).toContain("this session is the agent cli-test-node/heron.");
    await cue(["send", "cli-test-node/heron", "after clear"]);
    await queuedFor("th-b", "after clear");
    // Codex fires SessionEnd for the old thread only on exit; it no longer holds the agent.
    await hook("session-end", { session_id: "th-a", cwd: "/work/heron", reason: "other" });
    expect(await online("cli-test-node/heron")).toBe(true);
    await hook("session-end", { session_id: "th-b", cwd: "/work/heron", reason: "other" });
    expect(await online("cli-test-node/heron")).toBe(false);
  });

  it("passes a message too long for the command line as a pointer to cue inbox", async () => {
    await start("th-big", "/work/whale");
    const body = "x".repeat(200 * 1024);
    const sent = await cue(["send", "cli-test-node/whale"], {}, body);
    const id = sent.stdout.split(" ")[0] ?? "";
    const q = await queuedFor("th-big", "too long to deliver inline");
    expect(q.message).toContain(`cue ack ${id}`);
    expect(q.message.length).toBeLessThan(1000);
    // Handed over, not acked: the session acks it after reading it with cue inbox.
    const inbox = await cue(["inbox", "--json"], { CODEX_THREAD_ID: "th-big", ...hookEnv });
    expect(inbox.stdout).toContain(id);
  });

  it("after a cued restart, reconnects on the next prompt or cue command, not before", async () => {
    await start("th-keep", "/work/badger");
    await daemon.restart();
    await waitFor(() => (/agent messaging on .*agent\.sock/.test(daemon.log()) ? true : undefined), 10_000, "agent socket");
    // Never restored: cued cannot tell an open thread from one whose Codex exited while it was down.
    expect(daemon.log()).toContain("not restoring session th-keep: Codex sessions reconnect on their next prompt or cue command");
    expect(await online("cli-test-node/badger")).toBe(false);
    const sent = await cue(["send", "cli-test-node/badger", "while away"]);
    expect(sent.stdout).toContain("offline");

    const ensure = await hook("ensure", { session_id: "th-keep", transcript_path: codex.thread("th-keep"), cwd: "/work/badger", prompt: "go on" });
    expect(ensure.stdout).toContain("reconnected this session as cli-test-node/badger; 1 waiting message(s) are being delivered");
    await queuedFor("th-keep", "while away");

    // A cue command from the thread reconnects it too.
    await daemon.restart();
    await waitFor(() => (/agent messaging on .*agent\.sock/.test(daemon.log()) ? true : undefined), 10_000, "agent socket");
    expect(await online("cli-test-node/badger")).toBe(false);
    await cue(["agents"], { CODEX_THREAD_ID: "th-keep", ...hookEnv });
    expect(await online("cli-test-node/badger")).toBe(true);
  });

  it("a cue command from a codex exec thread does not register it", async () => {
    codex.thread("th-job", "exec");
    const before = (await agents()).length;
    const sent = await cue(["send", "cli-test-node/otter", "from a job"], { CODEX_THREAD_ID: "th-job", ...hookEnv });
    expect(sent.code).toBe(0);
    expect((await agents()).length).toBe(before);
    expect(sent.stdout).not.toContain("reconnected");
    const saved = SavedFile.parse(JSON.parse(readFileSync(join(daemon.dir, "data", "agent-sessions.json"), "utf8"))).sessions.map((s) => s.sessionId);
    expect(saved).not.toContain("th-job");
  });
});
