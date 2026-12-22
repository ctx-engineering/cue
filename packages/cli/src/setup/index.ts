import { homedir } from "node:os";
import { relative } from "node:path";
import { claudeInstaller } from "./claude.js";
import { codexInstaller } from "./codex.js";
import { applyChanges, findRoot, onPath, SCOPES, type HarnessInstaller, type Scope, type SetupContext } from "./plan.js";

export { CUE_SKILLS, renderSkill, SKILL_MARKER, type Skill } from "./skills.js";
export { claudeInstaller, CLAUDE_ALLOW_RULES, isCueHook, orderLike } from "./claude.js";
export { codexInstaller, codexPresent, isCueCodexHook, renderCodexRules, CODEX_RULE_VERBS } from "./codex.js";
export { applyChanges, findRoot, SCOPES, type FileChange, type HarnessInstaller, type Scope, type SetupContext, type SetupPlan } from "./plan.js";

/** Every coding agent `cue setup` can configure. pi and opencode join here. */
export const INSTALLERS: readonly HarnessInstaller[] = [claudeInstaller, codexInstaller];

export interface SetupCommand {
  readonly kind: "setup";
  /** Installer ids; empty means all of them. */
  readonly harnesses: readonly string[];
  readonly scope: Scope;
  readonly dir: string | null;
  readonly dryRun: boolean;
  readonly remove: boolean;
  readonly force: boolean;
  /** How hooks run cue; default `cue`, or this process's own path when cue is not on PATH. */
  readonly command: string | null;
}

export const SETUP_USAGE = `setup (hooks and skills for coding agents):
  cue setup [--harness LIST] [--scope user|project|local] [--dir DIR] [--dry-run] [--remove] [--force] [--command CMD]
                                install cue's hooks, permission rules and skills (harnesses: ${INSTALLERS.map((i) => i.id).join(", ")};
                                default scope user: $CLAUDE_CONFIG_DIR or ~/.claude, $CODEX_HOME or ~/.codex and ~/.agents/skills;
                                without --harness, Codex only when it is on this machine); run it again to update`;

export function isScope(value: string): value is Scope {
  return SCOPES.some((s) => s === value);
}

export interface SetupIo {
  out(text: string): void;
  err(text: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** This CLI's own launch command, for hooks when `cue` is not on PATH. */
  readonly self: string;
}

export function runSetup(command: SetupCommand, io: SetupIo): number {
  const unknown = command.harnesses.filter((h) => !INSTALLERS.some((i) => i.id === h));
  if (unknown.length > 0) {
    io.err(`setup: unknown harness ${unknown.join(", ")} (known: ${INSTALLERS.map((i) => i.id).join(", ")})\n`);
    return 2;
  }
  const installers = command.harnesses.length === 0 ? INSTALLERS : INSTALLERS.filter((i) => command.harnesses.includes(i.id));
  const warnings: string[] = [];
  let cueCommand = command.command;
  if (cueCommand === null) {
    if (onPath("cue", io.env)) cueCommand = "cue";
    else {
      cueCommand = io.self;
      if (!command.remove) {
        warnings.push(`cue is not on PATH, so hooks run ${cueCommand}. Agents call plain \`cue\`: install it globally (npm i -g @ctx-engineering/cue) or put it on PATH.`);
      }
    }
  }
  const ctx: SetupContext = {
    scope: command.scope,
    root: findRoot(command.dir ?? io.cwd),
    home: io.env["HOME"] ?? homedir(),
    env: io.env,
    remove: command.remove,
    force: command.force,
    cueCommand,
    explicit: command.harnesses.length > 0,
  };
  const show = (p: string) => (p.startsWith(ctx.root) && ctx.scope !== "user" ? relative(io.cwd, p) || p : p);

  let failed = false;
  for (const installer of installers) {
    let plan;
    try {
      plan = installer.plan(ctx);
    } catch (err) {
      io.err(`${installer.label}: ${err instanceof Error ? err.message : String(err)}\n`);
      failed = true;
      continue;
    }
    const verb = command.dryRun ? "would " : "";
    if (plan.skipped !== undefined) {
      io.out(`${installer.label}: skipped (${plan.skipped})\n`);
      continue;
    }
    io.out(`${installer.label} (${ctx.scope} scope${ctx.scope === "user" ? "" : `, ${ctx.root}`}):\n`);
    if (plan.changes.length === 0) io.out("  already up to date\n");
    for (const c of plan.changes) {
      const action = c.after === null ? `${verb}delete` : c.before === null ? `${verb}create` : `${verb}update`;
      io.out(`  ${action} ${show(c.path)}: ${c.summary}\n`);
    }
    for (const w of [...warnings, ...plan.warnings]) io.err(`  warning: ${w}\n`);
    if (!command.dryRun) {
      applyChanges(plan.changes);
      if (plan.changes.length > 0) for (const n of plan.notes) io.out(`  ${n}\n`);
    }
  }
  return failed ? 1 : 0;
}
