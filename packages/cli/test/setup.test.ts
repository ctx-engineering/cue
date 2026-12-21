import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_ALLOW_RULES, isCueHook, orderLike, parseCommand, runSetup, SKILL_MARKER, type SetupCommand } from "@ctx-engineering/cue";

/** Every path lives under a temp folder: never the real ~/.claude or this repo's .claude. */
describe("cue setup for Claude Code", () => {
  let base: string;
  let home: string;
  let config: string;
  let repo: string;
  let bin: string;
  let out: string;
  let err: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "cue-setup-"));
    home = join(base, "home");
    config = join(base, "claude-config");
    repo = join(base, "repo");
    bin = join(base, "bin");
    for (const d of [home, config, join(repo, ".git"), join(repo, "src"), bin]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "cue"), "#!/bin/sh\n");
    chmodSync(join(bin, "cue"), 0o755);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const setup = (args: string[], over: { cwd?: string; path?: string } = {}): number => {
    out = "";
    err = "";
    const command = parseCommand(["setup", ...args]);
    if (command.kind !== "setup") throw new Error(`not a setup command: ${args.join(" ")}`);
    const run: SetupCommand = command;
    return runSetup(run, {
      out: (t) => (out += t),
      err: (t) => (err += t),
      env: { HOME: home, CLAUDE_CONFIG_DIR: config, PATH: over.path ?? bin },
      cwd: over.cwd ?? join(repo, "src"),
      self: "/opt/cue/bin/cue.js",
    });
  };
  const json = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8"));

  it("parses the command", () => {
    expect(parseCommand(["setup"])).toEqual({ kind: "setup", harnesses: [], scope: "user", dir: null, dryRun: false, remove: false, force: false, command: null });
    expect(parseCommand(["setup", "claude", "--scope", "local", "--dry-run"])).toMatchObject({ harnesses: ["claude"], scope: "local", dryRun: true });
    expect(parseCommand(["setup", "--harness", "claude,codex"])).toMatchObject({ harnesses: ["claude", "codex"] });
    expect(parseCommand(["setup", "--scope", "team"])).toEqual({ kind: "help" });
  });

  it("installs hooks, allow rules and skills at user scope, keeping other settings", () => {
    const other = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "djournal hook start" }] }], Stop: [{ matcher: "x", hooks: [{ type: "command", command: "say done" }] }] }, permissions: { allow: ["Bash(git status)"], deny: ["Read(.env)"] }, model: "opus" };
    writeFileSync(join(config, "settings.json"), JSON.stringify(other));
    expect(setup([])).toBe(0);
    expect(err).toBe("");
    const s = json(join(config, "settings.json"));
    expect(s).toEqual({
      ...other,
      hooks: {
        ...other.hooks,
        SessionStart: [...other.hooks.SessionStart, { hooks: [{ type: "command", command: "cue claude-hook session-start" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "cue claude-hook session-end" }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "cue claude-hook ensure" }] }],
      },
      permissions: { allow: ["Bash(git status)", ...CLAUDE_ALLOW_RULES], deny: ["Read(.env)"] },
    });
    for (const name of ["cue-messaging", "cue-setup", "cue-jobs"]) {
      const skill = readFileSync(join(config, "skills", name, "SKILL.md"), "utf8");
      expect(skill).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: ".+"\\n---\\n`));
      expect(skill).toContain(SKILL_MARKER);
    }
    expect(out).toContain("create");
    expect(CLAUDE_ALLOW_RULES).not.toContain("Bash(cue submit:*)");

    // A second run changes nothing.
    const before = readFileSync(join(config, "settings.json"), "utf8");
    expect(setup([])).toBe(0);
    expect(out).toContain("already up to date");
    expect(readFileSync(join(config, "settings.json"), "utf8")).toBe(before);

    // --remove restores the original settings and deletes only cue's skills.
    mkdirSync(join(config, "skills", "mine"), { recursive: true });
    writeFileSync(join(config, "skills", "mine", "SKILL.md"), "mine");
    expect(setup(["--remove"])).toBe(0);
    expect(readFileSync(join(config, "settings.json"), "utf8")).toBe(`${JSON.stringify(other, null, 2)}\n`);
    expect(existsSync(join(config, "skills", "cue-messaging", "SKILL.md"))).toBe(false);
    expect(readFileSync(join(config, "skills", "mine", "SKILL.md"), "utf8")).toBe("mine");
  });

  it("writes nothing on --dry-run", () => {
    expect(setup(["--dry-run", "--scope", "project"])).toBe(0);
    expect(out).toContain("would create");
    expect(existsSync(join(repo, ".claude"))).toBe(false);
    expect(existsSync(join(config, "settings.json"))).toBe(false);
  });

  it("uses the repository root for project and local scope", () => {
    expect(setup(["--scope", "local"])).toBe(0);
    const hooks = json(join(repo, ".claude", "settings.local.json"))["hooks"];
    expect(JSON.stringify(hooks)).toContain("cue claude-hook session-start");
    expect(existsSync(join(repo, ".claude", "skills", "cue-jobs", "SKILL.md"))).toBe(true);
    expect(existsSync(join(repo, "src", ".claude"))).toBe(false);
  });

  it("does not install the hooks in a second scope unless forced", () => {
    expect(setup([])).toBe(0);
    expect(setup(["--scope", "project"])).toBe(0);
    expect(err).toMatch(/already in .*settings\.json; not adding them here too/);
    const project = json(join(repo, ".claude", "settings.json"));
    expect(project["hooks"]).toBeUndefined();
    expect(project["permissions"]).toEqual({ allow: [...CLAUDE_ALLOW_RULES] });
    expect(setup(["--scope", "project", "--force"])).toBe(0);
    expect(JSON.stringify(json(join(repo, ".claude", "settings.json"))["hooks"])).toContain("claude-hook session-end");
  });

  it("from a folder that is not a repository, never mistakes a Claude config dir for a project", () => {
    // Run from HOME, where ~/.claude/settings.json is a Claude config (another instance's user settings).
    const otherRoot = join(home, ".claude");
    mkdirSync(otherRoot, { recursive: true });
    writeFileSync(join(otherRoot, "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "cue claude-hook session-start" }] }] } }));
    // This instance (CLAUDE_CONFIG_DIR) gets its own hooks.
    expect(setup([], { cwd: home })).toBe(0);
    expect(err).toBe("");
    expect(JSON.stringify(json(join(config, "settings.json")))).toContain("claude-hook session-start");
    // The default instance's own settings, set up from HOME, keep their hooks.
    out = "";
    err = "";
    const command = parseCommand(["setup"]);
    if (command.kind !== "setup") throw new Error("not setup");
    expect(runSetup(command, { out: (t) => (out += t), err: (t) => (err += t), env: { HOME: home, PATH: bin }, cwd: home, self: "/x/cue.js" })).toBe(0);
    expect(err).toBe("");
    expect(JSON.stringify(json(join(otherRoot, "settings.json")))).toContain("claude-hook session-start");
  });

  it("keeps hooks already in this scope when re-run while another scope has them too", () => {
    expect(setup(["--scope", "project", "--force"])).toBe(0);
    expect(setup([])).toBe(0);
    expect(err).toMatch(/not adding them here too/);
    expect(setup(["--scope", "project"])).toBe(0);
    expect(JSON.stringify(json(join(repo, ".claude", "settings.json"))["hooks"])).toContain("claude-hook session-start");
  });

  it("refuses settings it cannot parse and leaves them alone", () => {
    writeFileSync(join(config, "settings.json"), "{ not json");
    expect(setup([])).toBe(1);
    expect(err).toMatch(/is not valid JSON/);
    expect(readFileSync(join(config, "settings.json"), "utf8")).toBe("{ not json");
    writeFileSync(join(config, "settings.json"), "[]");
    expect(setup([])).toBe(1);
    expect(err).toMatch(/does not look like Claude Code settings/);
  });

  it("leaves a skill it did not write unless forced", () => {
    mkdirSync(join(config, "skills", "cue-jobs"), { recursive: true });
    writeFileSync(join(config, "skills", "cue-jobs", "SKILL.md"), "hand-written");
    expect(setup([])).toBe(0);
    expect(err).toMatch(/cue-jobs\/SKILL\.md exists and was not written by cue setup/);
    expect(readFileSync(join(config, "skills", "cue-jobs", "SKILL.md"), "utf8")).toBe("hand-written");
    expect(setup(["--force"])).toBe(0);
    expect(readFileSync(join(config, "skills", "cue-jobs", "SKILL.md"), "utf8")).toContain(SKILL_MARKER);
  });

  it("hooks run its own path when cue is not on PATH, and say so", () => {
    expect(setup([], { path: join(base, "empty") })).toBe(0);
    expect(err).toMatch(/cue is not on PATH, so hooks run \/opt\/cue\/bin\/cue\.js/);
    expect(JSON.stringify(json(join(config, "settings.json")))).toContain("/opt/cue/bin/cue.js claude-hook session-start");
    // Its own hooks are still recognised, so a later run on PATH replaces rather than duplicates them.
    expect(setup([])).toBe(0);
    const start = JSON.stringify(json(join(config, "settings.json")));
    expect(start).not.toContain("/opt/cue");
    expect(start.match(/claude-hook session-start/g)).toHaveLength(1);
  });

  it("adds the UserPromptSubmit hook to an install from before it existed", () => {
    const old = {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "cue claude-hook session-start" }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: "cue claude-hook session-end" }] }],
      },
      permissions: { allow: [...CLAUDE_ALLOW_RULES] },
    };
    writeFileSync(join(config, "settings.json"), JSON.stringify(old));
    expect(setup([])).toBe(0);
    expect(err).toBe("");
    expect(json(join(config, "settings.json"))["hooks"]).toEqual({
      ...old.hooks,
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "cue claude-hook ensure" }] }],
    });
  });

  it("recognises cue's own hook commands only", () => {
    expect(isCueHook("cue claude-hook session-start")).toBe(true);
    expect(isCueHook("/usr/local/bin/cue claude-hook session-end")).toBe(true);
    expect(isCueHook("cue claude-hook ensure")).toBe(true);
    expect(isCueHook('"/opt/my apps/cue/bin/cue.js" claude-hook session-start')).toBe(true);
    expect(isCueHook("djournal hook session-start")).toBe(false);
    expect(isCueHook("rescue claude-hook session-start")).toBe(false);
    expect(orderLike({ b: 1, a: { y: 1, x: 2 }, c: 3 }, { a: { x: 0, y: 0 }, b: 0 })).toEqual({ a: { x: 2, y: 1 }, b: 1, c: 3 });
    expect(JSON.stringify(orderLike({ b: 1, a: 2 }, { a: 0, b: 0 }))).toBe('{"a":2,"b":1}');
  });

  it("rejects an unknown harness", () => {
    expect(setup(["--harness", "emacs"])).toBe(2);
    expect(err).toMatch(/unknown harness emacs/);
  });
});
