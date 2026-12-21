import { describe, expect, it } from "vitest";
import { fenceMargin, generateClientKey, hubNode, isTerminal, newJobId, parseConfig, poolKey, poolNode, JobSpecSchema } from "@cue/core";

describe("core", () => {
  it("parses a minimal cue.yaml with defaults", () => {
    const config = parseConfig({ pools: [{ harness: "claude" }] });
    expect(config.pools.map(poolKey)).toEqual(["claude:default"]);
    expect(config.isolation.kind).toBe("process-group");
    expect(config.limits.defaultMaxMinutes).toBe(60);
  });

  it("rejects duplicate pools", () => {
    expect(() => parseConfig({ pools: [{ harness: "claude" }, { harness: "claude" }] })).toThrow(/duplicate pool/);
  });

  it("binds pools to nodes and names the hub", () => {
    const single = parseConfig({ node: { id: "mac" }, pools: [{ harness: "claude" }] });
    expect(hubNode(single)).toBe("mac");
    expect(single.pools.map((p) => poolNode(single, p))).toEqual(["mac"]);
    expect(() => parseConfig({ node: { id: "mac" }, pools: [{ harness: "claude", node: "n1" }] })).toThrow(/runs on node n1, but no cluster/);
    // A runner must be able to stop its job before the hub can expire the lease.
    expect(fenceMargin(single)).toBe(0);
    const fit = (leaseTimeoutMs: number) => () => parseConfig({ node: { id: "mac" }, cluster: { hub: "n1", leaseTimeoutMs }, limits: { leaseTtlSec: 2, tickMs: 50 }, pools: [{ harness: "claude" }] });
    // TTL/2 = 1000 ms: the margin (timeout + 100) plus one more tick must fit.
    expect(fit(850)).not.toThrow();
    expect(fit(851)).toThrow(/at most half of limits.leaseTtlSec/);
    expect(fit(900)).toThrow(/at most half of limits.leaseTtlSec/);
    expect(fenceMargin(parseConfig({ node: { id: "mac" }, cluster: { hub: "n1" }, pools: [{ harness: "claude" }] }))).toBe(6000);
    const cluster = parseConfig({
      node: { id: "mac" },
      cluster: { hub: "n1", peers: ["n1:47102"] },
      pools: [{ harness: "claude", account: "a" }, { harness: "claude", account: "b", node: "n1" }],
    });
    expect(hubNode(cluster)).toBe("n1");
    expect(cluster.pools.map((p) => poolNode(cluster, p))).toEqual(["mac", "n1"]);
    expect(cluster.cluster?.syncIntervalMs).toBe(500);
  });

  it("validates clients", () => {
    const a = generateClientKey().publicKey;
    const b = generateClientKey().publicKey;
    const pools = [{ harness: "claude" }];
    const ok = parseConfig({ pools, clients: { alice: { publicKey: a } } });
    expect(ok.clients["alice"]).toMatchObject({ scope: "own", verbs: ["submit", "status", "list", "cancel", "logs", "events"] });
    expect(ok.safety.onDenial).toBe("flag");
    expect(() => parseConfig({ pools, clients: { alice: { publicKey: "nope" } } })).toThrow(/client alice: public key/);
    expect(() => parseConfig({ pools, clients: { alice: { publicKey: a }, bob: { publicKey: a } } })).toThrow(/share a public key/);
    expect(() => parseConfig({ pools, clients: { alice: { publicKey: b, lanes: ["x"], defaultLane: "y" } } })).toThrow(/defaultLane y/);
    expect(() => parseConfig({ pools, clients: { alice: { publicKey: b, verbs: ["delete"] } } })).toThrow();
  });

  it("validates job specs and ids", () => {
    const spec = JobSpecSchema.parse({ prompt: "fix the flaky test", requester: "bot-a" });
    expect(spec.priority).toBe(50);
    expect(newJobId()).toMatch(/^job-\d{8}-[0-9a-f]{6}$/);
    expect(isTerminal("timeout")).toBe(true);
    expect(isTerminal("running")).toBe(false);
  });
});

describe("cue.example.yaml", () => {
  it("is a valid config", async () => {
    const { loadConfig } = await import("@cue/core");
    const config = loadConfig(new URL("../../../cue.example.yaml", import.meta.url).pathname);
    expect(config.pools).toHaveLength(3);
    expect(config.isolation.kind).toBe("systemd-scope");
  });
});
