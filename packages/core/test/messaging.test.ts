import { describe, expect, it } from "vitest";
import { aliasMatches, generateClientKey, isAlias, makeAlias, messagingClient, newAgentId, newMessageId, isAgentId, isMessageId, parseConfig, slugSegment } from "@cue/core";

describe("aliases", () => {
  it("slugs folder and session names into one segment", () => {
    expect(slugSegment("cue")).toBe("cue");
    expect(slugSegment("My Project (v2)")).toBe("my-project-v2");
    expect(slugSegment("Café-Ünïcode")).toBe("cafe-unicode");
    expect(slugSegment("..hidden")).toBe("hidden");
    expect(slugSegment("!!!")).toBeNull();
    expect(slugSegment("a".repeat(100))).toHaveLength(64);
  });

  it("makes <client>/<name> aliases", () => {
    expect(makeAlias("alice", "cue")).toBe("alice/cue");
    expect(makeAlias("Alice@Mac", "Reviewer Bot")).toBe("alice-mac/reviewer-bot");
    expect(makeAlias("alice", "///")).toBeNull();
    expect(isAlias("alice/cue")).toBe(true);
    expect(isAlias("alice")).toBe(false);
    expect(isAlias("Alice/cue")).toBe(false);
  });

  it("matches exact aliases and prefixes", () => {
    expect(aliasMatches("alice/cue", ["alice/*"])).toBe(true);
    expect(aliasMatches("alice/cue", ["alice/cue"])).toBe(true);
    expect(aliasMatches("bob/cue", ["alice/*", "carol/cue"])).toBe(false);
    expect(aliasMatches("anything/x", ["*"])).toBe(true);
  });

  it("generates valid ids", () => {
    expect(isAgentId(newAgentId())).toBe(true);
    expect(isMessageId(newMessageId())).toBe(true);
  });
});

describe("messaging config", () => {
  const key = generateClientKey().publicKey;

  it("allows a node with no pools and defaults the messaging client to the node id", () => {
    const config = parseConfig({ node: { id: "mac" }, pools: [] });
    expect(config.pools).toEqual([]);
    expect(config.messaging).toMatchObject({ enabled: true, maxBytes: 65536, maxDeliveries: 5, aliasReserveDays: 30 });
    expect(messagingClient(config)).toBe("mac");
    expect(messagingClient(parseConfig({ pools: [], messaging: { enabled: false } }))).toBeNull();
  });

  it("needs a configured client to act as when clients exist", () => {
    const pub = parseConfig({ pools: [], clients: {} });
    expect(messagingClient(pub)).toBe("cued");
    expect(messagingClient(parseConfig({ pools: [], clients: { alice: { publicKey: key } } }))).toBeNull();
    expect(() => parseConfig({ pools: [], clients: { alice: { publicKey: key } }, messaging: { client: "bob" } })).toThrow(/not a configured client/);
  });

  it("accepts alias patterns for agents and sendTo", () => {
    expect(() => parseConfig({ pools: [], clients: { alice: { publicKey: key, agents: ["alice/*"], sendTo: ["*", "bob/rev"] } } })).not.toThrow();
    expect(() => parseConfig({ pools: [], clients: { alice: { publicKey: key, agents: ["Alice/X"] } } })).toThrow();
  });
});
