import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newMessageId, type AgentId } from "@cue/core";
import { AliasTakenError, openSqliteStore, type Store } from "@cue/store";

const T0 = Date.parse("2026-12-17T10:00:00.000Z");
const DAY = 86_400_000;

describe("agent messaging store", () => {
  const clock = { t: T0 };
  let st: Store;
  const open = (origin: string) => openSqliteStore(":memory:", { origin, now: () => clock.t });

  beforeEach(() => {
    clock.t = T0;
    st = open("n1");
  });
  afterEach(() => st.close());

  const agent = (sessionId: string | null = "s1") => st.createAgent({ client: "alice", sessionId, node: "n1" });
  const send = (to: AgentId, body = "hi", toAlias = "alice/x") =>
    st.insertMessage({ id: newMessageId(), fromClient: "bob", fromAgent: null, fromAlias: null, toAgent: to, toAlias, body, replyTo: null });

  it("creates an agent and finds it by session", () => {
    const a = agent("sess-1");
    expect(a).toMatchObject({ client: "alice", sessionId: "sess-1", node: "n1", primary: null, aliases: [], retiredAt: null });
    expect(st.agentBySession("sess-1")?.id).toBe(a.id);
    expect(st.getAgent(a.id)?.id).toBe(a.id);
    expect(st.listAgents({ client: "alice" }).map((x) => x.id)).toEqual([a.id]);
    expect(st.listAgents({ client: "bob" })).toEqual([]);
  });

  it("makes the first alias primary, and a rename keeps the old alias on the same agent", () => {
    const a = agent();
    st.bindAlias({ alias: "alice/cue", agentId: a.id, primary: false, reserveMs: DAY });
    expect(st.getAgent(a.id)).toMatchObject({ primary: "alice/cue", aliases: ["alice/cue"] });
    clock.t += 1000;
    st.bindAlias({ alias: "alice/reviewer", agentId: a.id, primary: true, reserveMs: DAY });
    expect(st.getAgent(a.id)).toMatchObject({ primary: "alice/reviewer", aliases: ["alice/reviewer", "alice/cue"] });
    expect(st.aliasInfo("alice/cue")).toMatchObject({ agentId: a.id, primary: false, releasedAt: null });
  });

  it("refuses an alias held by another agent, and one released less than the reservation ago", () => {
    const a = agent("s1");
    const b = agent("s2");
    st.bindAlias({ alias: "alice/cue", agentId: a.id, primary: true, reserveMs: DAY });
    expect(() => st.bindAlias({ alias: "alice/cue", agentId: b.id, primary: true, reserveMs: DAY })).toThrow(AliasTakenError);
    expect(st.releaseAlias({ alias: "alice/cue", agentId: b.id })).toBe(false);
    expect(st.releaseAlias({ alias: "alice/cue", agentId: a.id })).toBe(true);
    expect(st.getAgent(a.id)?.aliases).toEqual([]);
    clock.t += DAY - 1;
    expect(() => st.bindAlias({ alias: "alice/cue", agentId: b.id, primary: true, reserveMs: DAY })).toThrow(AliasTakenError);
    // Its own agent may take it back at once.
    st.bindAlias({ alias: "alice/cue", agentId: a.id, primary: true, reserveMs: DAY });
    st.releaseAlias({ alias: "alice/cue", agentId: a.id });
    clock.t += DAY;
    expect(st.bindAlias({ alias: "alice/cue", agentId: b.id, primary: true, reserveMs: DAY }).agentId).toBe(b.id);
  });

  it("promotes the oldest remaining alias when the primary is released", () => {
    const a = agent();
    st.bindAlias({ alias: "alice/one", agentId: a.id, primary: true, reserveMs: DAY });
    clock.t += 1;
    st.bindAlias({ alias: "alice/two", agentId: a.id, primary: false, reserveMs: DAY });
    clock.t += 1;
    st.bindAlias({ alias: "alice/three", agentId: a.id, primary: true, reserveMs: DAY });
    st.releaseAlias({ alias: "alice/three", agentId: a.id });
    expect(st.getAgent(a.id)).toMatchObject({ primary: "alice/one", aliases: ["alice/one", "alice/two"] });
  });

  it("moves a message forward through delivery and ack, and lists unacked oldest first", () => {
    const a = agent();
    const m1 = send(a.id, "first");
    const m2 = send(a.id, "second");
    expect(m1).toMatchObject({ status: "pending", deliveries: 0, fromClient: "bob", toAgent: a.id, body: "first" });
    expect(st.unacked(a.id).map((m) => m.body)).toEqual(["first", "second"]);
    expect(st.markDelivered(m1.id)).toMatchObject({ status: "delivered", deliveries: 1 });
    expect(st.markDelivered(m1.id)).toMatchObject({ status: "delivered", deliveries: 2 });
    expect(st.ackMessage(m1.id)).toMatchObject({ status: "acked" });
    expect(st.markDelivered(m1.id)).toMatchObject({ status: "acked", deliveries: 2 });
    expect(st.markUndeliverable(m1.id)?.status).toBe("acked");
    expect(st.unacked(a.id).map((m) => m.id)).toEqual([m2.id]);
    expect(st.markUndeliverable(m2.id)?.status).toBe("undeliverable");
    // A late ack still wins.
    expect(st.ackMessage(m2.id)?.status).toBe("acked");
    expect(st.listMessages({ toAgent: a.id }).map((m) => m.id)).toEqual([m2.id, m1.id]);
    expect(st.listMessages({ fromClient: "bob", status: ["acked"], limit: 1 })).toHaveLength(1);
  });

  it("rebuilds agents, aliases and messages on another store from the history", () => {
    const a = agent();
    st.bindAlias({ alias: "alice/cue", agentId: a.id, primary: true, reserveMs: DAY });
    st.bindAlias({ alias: "alice/rev", agentId: a.id, primary: true, reserveMs: DAY });
    const m = send(a.id);
    st.markDelivered(m.id);
    st.ackMessage(m.id);
    const copy = open("n2");
    copy.applyHistory(st.readHistory({}));
    expect(copy.getAgent(a.id)).toEqual(st.getAgent(a.id));
    expect(copy.aliasInfo("alice/cue")).toEqual(st.aliasInfo("alice/cue"));
    expect(copy.getMessage(m.id)).toEqual(st.getMessage(m.id));
    copy.close();
  });

  it("never moves a replicated message backwards", () => {
    const a = agent();
    const m = send(a.id);
    const copy = open("n2");
    copy.applyHistory(st.readHistory({}));
    copy.markDelivered(m.id);
    copy.ackMessage(m.id);
    // n1 only counted a delivery attempt; its later row must not undo n2's ack.
    st.markDelivered(m.id);
    st.markDelivered(m.id);
    copy.applyHistory(st.readHistory({}));
    expect(copy.getMessage(m.id)).toMatchObject({ status: "acked", deliveries: 2 });
    copy.close();
  });
});

describe("messaging schema migration", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cue-msg-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("adds the messaging tables to a v5 database", async () => {
    const path = join(dir, "v5.db");
    openSqliteStore(path).close();
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE agents; DROP TABLE aliases; DROP TABLE messages; PRAGMA user_version = 5");
    raw.close();
    const st = openSqliteStore(path);
    const a = st.createAgent({ client: "alice", sessionId: "s", node: "local" });
    expect(st.getAgent(a.id)?.client).toBe("alice");
    st.close();
    const check = new DatabaseSync(path);
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    check.close();
  });
});
