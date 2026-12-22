import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { isCueCodexHook, parseCommand, renderCodexRules, runSetup, SKILL_MARKER, type SetupCommand } from "@ctx-engineering/cue";

/** Every path lives under a temp folder: never the real ~/.codex, ~/.agents or this repo. */
describe("cue setup for Codex", () => {
  let base: string;
  let home: string;
  let codexHome: string;
  let repo: string;
  let bin: string;
  let out: string;
  let err: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "cue-setup-codex-"));
    home = join(base, "home");
    codexHome = join(base, "codex-home");
    repo = join(base, "repo");
    bin = join(base, "bin");
    for (const d of [home, join(repo, ".git"), join(repo, "src"), bin]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "cue"), "#!/bin/sh\n");
    chmodSync(join(bin, "cue"), 0o755);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const setup = (args: string[], over: { env?: Record<string, string> } = {}): number => {
    out = "";
    err = "";
    const command = parseCommand(["setup", ...args]);
    if (command.kind !== "setup") throw new Error(`not a setup command: ${args.join(" ")}`);
    const run: SetupCommand = command;
    return runSetup(run, {
      out: (t) => (out += t),
      err: (t) => (err += t),
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(base, "claude"), CODEX_HOME: codexHome, PATH: bin, CUE_CODEX_BIN: "/opt/codex/bin/codex", ...over.env },
      cwd: join(repo, "src"),
      self: "/opt/cue/bin/cue.js",
    });
  };
  const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
  const cueGroups = (arg: string, timeout: number) => [{ hooks: [{ type: "command", command: `cue codex-hook ${arg}`, timeout }] }];

  it("installs hooks after the ones already there, a rules file and skills at user scope", () => {
    const herdr = { type: "command", command: "bash '/x/herdr-agent-state.sh' session", timeout: 10 };
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "hooks.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [herdr] }] } }));
    expect(setup(["--harness", "codex"])).toBe(0);
    expect(err).toBe("");
    expect(json(join(codexHome, "hooks.json"))).toEqual({
      hooks: {
        SessionStart: [{ hooks: [herdr] }, ...cueGroups("session-start", 10)],
        UserPromptSubmit: cueGroups("ensure", 10),
        SessionEnd: cueGroups("session-end", 3),
      },
    });
    expect(readFileSync(join(codexHome, "rules", "cue.rules"), "utf8")).toBe(renderCodexRules());
    expect(renderCodexRules()).toContain('prefix_rule(pattern = ["cue", ["send", "inbox", "ack", "agents", "name", "sent"]], decision = "allow"');
    for (const skill of ["cue-jobs", "cue-messaging", "cue-setup"]) {
      expect(readFileSync(join(home, ".agents", "skills", skill, "SKILL.md"), "utf8")).toContain(SKILL_MARKER);
    }
    expect(out).toContain("open /hooks in Codex and trust");

    // Re-running changes nothing, so the user's trust in the hooks stays valid.
    const before = readFileSync(join(codexHome, "hooks.json"), "utf8");
    expect(setup(["--harness", "codex"])).toBe(0);
    expect(out).toContain("already up to date");
    expect(readFileSync(join(codexHome, "hooks.json"), "utf8")).toBe(before);
  });

  it("removes only what it installed", () => {
    expect(setup(["--harness", "codex"])).toBe(0);
    const hooks = join(codexHome, "hooks.json");
    const installed = z.object({ hooks: z.record(z.string(), z.unknown()) }).parse(json(hooks));
    const withMine = { hooks: { ...installed.hooks, Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } };
    writeFileSync(hooks, JSON.stringify(withMine));
    expect(setup(["--harness", "codex", "--remove"])).toBe(0);
    expect(json(hooks)).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
    expect(existsSync(join(codexHome, "rules", "cue.rules"))).toBe(false);
    expect(existsSync(join(home, ".agents", "skills", "cue-messaging", "SKILL.md"))).toBe(false);
  });

  it("writes project scope into the repository's .codex and .agents, and refuses local scope", () => {
    expect(setup(["--harness", "codex", "--scope", "project"])).toBe(0);
    expect(existsSync(join(repo, ".codex", "hooks.json"))).toBe(true);
    expect(existsSync(join(repo, ".codex", "rules", "cue.rules"))).toBe(true);
    expect(existsSync(join(repo, ".agents", "skills", "cue-jobs", "SKILL.md"))).toBe(true);
    expect(out).toContain("trusted projects");

    expect(setup(["--harness", "codex", "--scope", "local"])).toBe(1);
    expect(err).toContain("Codex has no machine-local project settings");
  });

  it("without --harness, sets Codex up only when it is on this machine", () => {
    expect(setup([])).toBe(0);
    expect(out).toContain("Codex: skipped (Codex not found");
    expect(existsSync(join(codexHome, "hooks.json"))).toBe(false);

    mkdirSync(codexHome, { recursive: true });
    expect(setup([])).toBe(0);
    expect(existsSync(join(codexHome, "hooks.json"))).toBe(true);

    // Local scope is Claude's alone: Codex steps aside.
    expect(setup(["--scope", "local"])).toBe(0);
    expect(out).toContain("Codex: skipped (Codex has no local scope");
  });

  it("does not add the hooks in a second scope unless forced", () => {
    expect(setup(["--harness", "codex"])).toBe(0);
    expect(setup(["--harness", "codex", "--scope", "project"])).toBe(0);
    expect(err).toContain("cue's hooks are already in");
    expect(existsSync(join(repo, ".codex", "hooks.json"))).toBe(false);
  });

  it("warns when it cannot find the native codex binary", () => {
    expect(setup(["--harness", "codex"], { env: { CUE_CODEX_BIN: "" } })).toBe(0);
    expect(err).toContain("set CUE_CODEX_BIN");
  });

  it("refuses a hooks file it cannot parse and leaves it alone", () => {
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "hooks.json"), "{ not json");
    expect(setup(["--harness", "codex"])).toBe(1);
    expect(err).toContain("is not valid JSON");
    expect(readFileSync(join(codexHome, "hooks.json"), "utf8")).toBe("{ not json");
  });

  it("recognises cue's own Codex hook commands only", () => {
    expect(isCueCodexHook("cue codex-hook session-start")).toBe(true);
    expect(isCueCodexHook("/usr/local/bin/cue codex-hook ensure")).toBe(true);
    expect(isCueCodexHook('node "/opt/cue/bin/cue.js" codex-hook session-end')).toBe(true);
    expect(isCueCodexHook("cue claude-hook session-start")).toBe(false);
    expect(isCueCodexHook("rescue codex-hook session-start")).toBe(false);
  });
});
