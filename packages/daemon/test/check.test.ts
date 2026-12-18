import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseConfig } from "@cue/core";
import { claudeAdapter, codexAdapter } from "@cue/harness";
import { describeConfig } from "../src/daemon.js";

const adapters = [claudeAdapter, codexAdapter];

describe("cued --check", () => {
  it("describes a single node", () => {
    const lines = describeConfig(parseConfig({ node: { id: "mac" }, pools: [{ harness: "claude", account: "work", concurrency: 2 }] }), adapters);
    expect(lines).toEqual([
      "node mac, data in .cue-data, gossip 127.0.0.1:47102",
      "no cluster: a single node",
      "pools here: claude:work (concurrency 2)",
      "agent messaging: on, as client mac",
    ]);
  });

  it("splits pools by node and warns about unbound and unrouted pools in a cluster", () => {
    const config = parseConfig({
      node: { id: "n2", bindAddress: "0.0.0.0", advertiseAddress: "10.0.0.2" },
      cluster: { hub: "n1", peers: ["10.0.0.1:47102"] },
      pools: [
        { harness: "claude", account: "n1", node: "n1" },
        { harness: "codex", account: "n2", node: "n2", enabled: false },
        { harness: "claude", account: "spare" },
      ],
      routing: [{ name: "all", use: ["claude:n1", "codex"] }],
    });
    const lines = describeConfig(config, adapters);
    expect(lines).toContain("cluster hub n1, peers 10.0.0.1:47102");
    expect(lines).toContain("pools here: codex:n2 (concurrency 1, disabled), claude:spare (concurrency 1)");
    expect(lines).toContain("pools on other nodes: claude:n1@n1");
    expect(lines).toContain("warning: claude:spare has no node: each daemon would take it as its own; set pools[].node");
    expect(lines).toContain('warning: no routing rule uses claude:spare; only jobs pinned with "harness" reach it');
  });

  it("refuses what cued would refuse: unknown harness, bad options, duplicate pools", () => {
    expect(() => describeConfig(parseConfig({ pools: [{ harness: "emacs" }] }), adapters)).toThrow(/unknown harness "emacs"/);
    expect(() => describeConfig(parseConfig({ pools: [{ harness: "codex", options: { sandbox: "everything" } }] }), adapters)).toThrow(/invalid options/);
    expect(() => parseConfig({ pools: [{ harness: "claude" }, { harness: "claude" }] })).toThrow(/duplicate pool claude:default/);
    // Another node's harness is that node's business.
    expect(() => describeConfig(parseConfig({ node: { id: "n1" }, cluster: { hub: "n1" }, pools: [{ harness: "emacs", node: "n9" }] }), adapters)).not.toThrow();
  });

  describe("the binary", () => {
    let dir: string;
    const cued = join(import.meta.dirname, "..", "dist", "cued.js");
    beforeAll(() => {
      execFileSync("npx", ["tsc", "-b", "packages/daemon"], { cwd: join(import.meta.dirname, "..", "..", "..") });
      dir = mkdtempSync(join(tmpdir(), "cued-check-"));
    }, 120_000);
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("prints ok for a valid config and exits 1 with the reason otherwise, starting nothing", () => {
      writeFileSync(join(dir, "good.yaml"), "node: { id: solo }\npools: []\n");
      const good = spawnSync(process.execPath, [cued, "--check", join(dir, "good.yaml")], { encoding: "utf8", env: { ...process.env, CUE_COOKIE: "" } });
      expect(good.status).toBe(0);
      expect(good.stdout).toContain("pools here: none");
      expect(good.stdout.trim().endsWith("ok")).toBe(true);
      writeFileSync(join(dir, "bad.yaml"), "pools:\n  - { harness: claude, node: elsewhere }\n");
      const bad = spawnSync(process.execPath, [cued, "--check", join(dir, "bad.yaml")], { encoding: "utf8" });
      expect(bad.status).toBe(1);
      expect(bad.stderr).toMatch(/runs on node elsewhere, but no cluster is configured/);
    });
  });
});
