import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type CueConfigInput } from "@cue/core";
import { connectAgentSocket, startCued, type AgentSocketClient, type Cued, type DeliveryOutcome, type PushedMessage, type SessionSink, type SinkSpec } from "@cue/daemon";
import { z } from "zod";
import type { MessageRecord } from "@cue/store";

const Agent = z.looseObject({ id: z.string(), primary: z.string().nullable(), aliases: z.array(z.string()), online: z.boolean() });
const Agents = z.array(Agent);
const Reg = z.object({ agent: Agent, notices: z.array(z.string()), backlog: z.number() });
const Sent = z.looseObject({ id: z.string(), online: z.boolean() });
const Msgs = z.array(z.looseObject({ id: z.string(), status: z.string(), body: z.string() }));

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 5000, label = "condition"): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** A scripted sink: each delivery takes the next outcome (the last one repeats). */
class FakeSink implements SessionSink {
  readonly kind = "fake";
  readonly received: string[] = [];
  gone = false;
  name: string | null = null;
  constructor(private readonly outcomes: DeliveryOutcome[]) {}
  async deliver(m: MessageRecord): Promise<DeliveryOutcome> {
    this.received.push(m.body);
    return this.outcomes.length > 1 ? (this.outcomes.shift() ?? "acked") : (this.outcomes[0] ?? "acked");
  }
  alive = () => !this.gone;
  close = () => undefined;
  userName = () => this.name;
}

describe("agent messaging in cued", () => {
  let dir: string;
  let cued: Cued | null = null;
  const clients: AgentSocketClient[] = [];
  const sinks = new Map<string, FakeSink>();
  let script: DeliveryOutcome[] = ["acked"];

  const socket = () => join(dir, "agent.sock");

  async function start(over: Partial<CueConfigInput> = {}): Promise<Cued> {
    const config = parseConfig({
      dataDir: join(dir, "data"),
      node: { id: "n1" },
      pools: [],
      ...over,
      messaging: { redeliverAfterSec: 0.05, maxDeliveries: 3, ...(over.messaging ?? {}) },
    });
    cued = await startCued({
      config,
      adapters: [],
      network: { kind: "local" },
      agentSocket: socket(),
      messagingTickMs: 20,
      agentSinks: (spec: SinkSpec) => {
        const sink = new FakeSink([...script]);
        sinks.set(spec.sessionId, sink);
        return sink;
      },
    });
    return cued;
  }

  async function client(): Promise<AgentSocketClient> {
    const c = await connectAgentSocket(socket());
    clients.push(c);
    return c;
  }

  /** Attaches a session whose messages are pushed to the returned list. */
  async function attach(sessionId: string, cwd = "/work/cue", extra: Record<string, unknown> = {}) {
    const c = await client();
    const pushed: PushedMessage[] = [];
    c.onMessage((m) => pushed.push(m));
    const reg = Reg.parse(await c.request("attach", { sessionId, cwd, ...extra }));
    return { c, pushed, reg };
  }

  const claudeSpec = (sessionId: string) => ({ kind: "claude", pid: process.pid, socketPath: "/nonexistent", token: "t", transcriptPath: "/nonexistent", sessionId });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-msg-"));
    script = ["acked"];
    sinks.clear();
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await cued?.shutdown();
    cued = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves a socket only its own user can open", async () => {
    await start();
    expect(statSync(socket()).mode & 0o777).toBe(0o600);
    const c = await client();
    expect(await c.request("ping")).toEqual({ pong: true, client: "n1" });
  });

  it("names agents <client>/<folder>, suffixes a second one, and round-trips a message", async () => {
    await start();
    const a = await attach("sess-a", "/home/me/cue");
    const b = await attach("sess-b", "/other/cue");
    expect(a.reg.agent.primary).toBe("n1/cue");
    expect(b.reg.agent.primary).toBe("n1/cue-2");
    expect(b.reg.notices).toEqual(["n1/cue is held by another agent; this session is n1/cue-2"]);

    const sent = Sent.parse(await a.c.request("send", { session: "sess-a", to: "cue-2", body: "hello b" }));
    expect(sent.online).toBe(true);
    const got = await waitFor(() => b.pushed[0], 2000, "push");
    expect(got.message).toMatchObject({ id: sent.id, body: "hello b", fromAlias: "n1/cue", toAlias: "n1/cue-2", fromClient: "n1" });
    expect(got.text).toBe(`[cue ${sent.id} from n1/cue]\nhello b`);

    // Pushed but not acked: still in the inbox until acked.
    const inbox = Msgs.parse(await b.c.request("inbox", { session: "sess-b" }));
    expect(inbox.map((m) => m.id)).toEqual([sent.id]);
    expect(await b.c.request("ack", { session: "sess-b", ids: [sent.id] })).toEqual([sent.id]);
    expect(await b.c.request("inbox", { session: "sess-b" })).toEqual([]);
    const mine = Msgs.parse(await a.c.request("sent", { session: "sess-a" }));
    expect(mine[0]).toMatchObject({ id: sent.id, status: "acked" });
  });

  it("keeps messages for an offline agent and delivers them when its session comes back", async () => {
    await start();
    const b = await attach("sess-b", "/x/bee");
    b.c.close();
    await waitFor(async () => {
      const list = Agents.parse(await (await client()).request("agents"));
      return list.find((x) => x.primary === "n1/bee" && !x.online);
    }, 2000, "offline");
    const s = await client();
    const m1 = Sent.parse(await s.request("send", { to: "n1/bee", body: "one" }));
    await s.request("send", { to: "n1/bee", body: "two" });
    expect(m1.online).toBe(false);
    const again = await attach("sess-b", "/x/bee");
    expect(again.reg.backlog).toBe(2);
    expect(again.reg.agent.id).toBe(b.reg.agent.id);
    await waitFor(() => (again.pushed.length === 2 ? true : undefined), 2000, "backlog");
    expect(again.pushed.map((p) => p.message["body"])).toEqual(["one", "two"]);
  });

  it("keeps identity across a rename: messages to the old alias reach the same agent", async () => {
    await start();
    const b = await attach("sess-b", "/x/bee");
    const renamed = Agent.parse(await b.c.request("name", { session: "sess-b", name: "reviewer" }));
    expect(renamed).toMatchObject({ primary: "n1/reviewer", aliases: ["n1/reviewer", "n1/bee"] });
    const s = await client();
    await s.request("send", { to: "n1/bee", body: "to the old name" });
    await s.request("send", { to: "n1/reviewer", body: "to the new name" });
    await waitFor(() => (b.pushed.length === 2 ? true : undefined), 2000, "both");
    expect(b.pushed.map((p) => p.message["toAlias"])).toEqual(["n1/bee", "n1/reviewer"]);
    // A released alias is reserved: another agent can't take it yet.
    await b.c.request("name", { session: "sess-b", release: "bee" });
    const c = await attach("sess-c", "/y/bee");
    expect(c.reg.agent.primary).toBe("n1/bee-2");
    await expect(s.request("send", { to: "n1/bee", body: "x" })).rejects.toThrow(/no agent is called n1\/bee/);
  });

  it("uses the explicit name and the user-given session name, and follows a later rename", async () => {
    await start();
    const r = Reg.parse(await (await client()).request("register", { sessionId: "s1", cwd: "/w/proj", sessionName: "Planner Bot", sink: claudeSpec("s1") }));
    expect(r.agent.primary).toBe("n1/planner-bot");
    const sink = sinks.get("s1");
    if (!sink) throw new Error("no sink");
    sink.name = "Lead";
    const s = await client();
    await waitFor(async () => {
      const list = Agents.parse(await s.request("agents"));
      return list.find((x) => x.primary === "n1/lead");
    }, 2000, "rename");
    const e = Reg.parse(await s.request("register", { sessionId: "s2", cwd: "/w/proj", name: "ops", sink: claudeSpec("s2") }));
    expect(e.agent.primary).toBe("n1/ops");
  });

  it("retries a delivery the session did not take, in order, then gives up", async () => {
    script = ["failed", "acked"];
    await start();
    const s = await client();
    await s.request("register", { sessionId: "s1", cwd: "/w/a", sink: claudeSpec("s1") });
    const m1 = Sent.parse(await s.request("send", { to: "n1/a", body: "first" }));
    const m2 = Sent.parse(await s.request("send", { to: "n1/a", body: "second" }));
    const sink = sinks.get("s1");
    if (!sink) throw new Error("no sink");
    await waitFor(() => (sink.received.length >= 3 ? true : undefined), 3000, "retry");
    // The failed first message is retried before the second is tried at all.
    expect(sink.received.slice(0, 3)).toEqual(["first", "first", "second"]);
    const sent = Msgs.parse(await s.request("sent", {}));
    expect(sent.map((m) => [m.id, m.status])).toEqual([
      [m2.id, "acked"],
      [m1.id, "acked"],
    ]);

    script = ["failed"];
    await s.request("register", { sessionId: "s2", cwd: "/w/b", sink: claudeSpec("s2") });
    const m3 = Sent.parse(await s.request("send", { to: "n1/b", body: "never" }));
    await waitFor(async () => {
      const all = Msgs.parse(await s.request("sent", {}));
      return all.find((m) => m.id === m3.id && m.status === "undeliverable");
    }, 3000, "undeliverable");
    expect(sinks.get("s2")?.received).toEqual(["never", "never", "never"]);
  });

  it("drops a session whose sink is gone; its messages wait", async () => {
    await start();
    const s = await client();
    await s.request("register", { sessionId: "s1", cwd: "/w/gone", sink: claudeSpec("s1") });
    const sink = sinks.get("s1");
    if (!sink) throw new Error("no sink");
    sink.gone = true;
    await waitFor(async () => {
      const list = Agents.parse(await s.request("agents"));
      return list.find((x) => x.primary === "n1/gone" && !x.online);
    }, 2000, "dropped");
    const m = Sent.parse(await s.request("send", { to: "n1/gone", body: "later" }));
    expect(m.online).toBe(false);
    expect((Msgs.parse(await s.request("inbox", { agent: "n1/gone" }))).map((x) => x.body)).toEqual(["later"]);
  });

  it("rejects oversized messages and unknown aliases", async () => {
    await start({ messaging: { maxBytes: 10 } });
    const s = await client();
    await attach("s1", "/w/a");
    await expect(s.request("send", { to: "n1/a", body: "x".repeat(11) })).rejects.toThrow(/limit is 10/);
    await expect(s.request("send", { to: "n1/nobody", body: "x" })).rejects.toThrow(/no agent is called/);
  });

  it("serves remote clients through the gateway", async () => {
    const c = await start();
    const b = await attach("s1", "/w/bee");
    const reply = await c.gateway.send({ to: "n1/bee", body: "from afar" });
    await waitFor(() => b.pushed[0], 2000, "push");
    expect(b.pushed[0]?.message).toMatchObject({ fromClient: null, fromAlias: null, body: "from afar" });
    expect(b.pushed[0]?.text).toBe("[cue " + b.pushed[0]?.message.id + " from an unknown sender, unverified, no reply address]\nfrom afar");
    expect((await c.gateway.agents()).map((a) => a.primary)).toEqual(["n1/bee"]);
    expect((await c.gateway.inbox({ agent: "n1/bee" })).map((m) => m.id)).toEqual([reply.id]);
    expect(await c.gateway.ack({ agent: "n1/bee", ids: [reply.id] })).toEqual([reply.id]);
    expect((await c.gateway.sent()).map((m) => m.status)).toEqual(["acked"]);
  });
});
