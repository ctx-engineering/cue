import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { codexHome, resolveCodexBin } from "../codex.js";
import { onPath, readText, type FileChange, type HarnessInstaller, type Scope, type SetupContext, type SetupPlan } from "./plan.js";
import { CUE_SKILLS, renderSkill, SKILL_MARKER } from "./skills.js";
import { orderLike } from "./claude.js";

/**
 * Codex CLI: SessionStart/SessionEnd hooks that register the thread for cue
 * messaging, a UserPromptSubmit hook that reconnects it and marks peer-message
 * turns, a rules file that lets the messaging verbs run outside Codex's sandbox
 * without a prompt (inside it they cannot reach cued), and cue's skills.
 *
 * Scopes: user (`$CODEX_HOME`, default `~/.codex`; skills in `~/.agents/skills`)
 * and project (`.codex/` and `.agents/skills/` in the repository, shared
 * through git, loaded only when the project is trusted). Codex has no
 * machine-local project layer, so local scope is refused.
 *
 * Codex runs a new or changed hook only after the user trusts it in `/hooks`.
 * cue's hook groups are appended, so hooks already there keep their positions
 * and their trust.
 */

const HOOK_EVENTS = {
  SessionStart: { arg: "session-start", timeout: 10 },
  UserPromptSubmit: { arg: "ensure", timeout: 10 },
  // Codex caps SessionEnd hooks at 3 seconds.
  SessionEnd: { arg: "session-end", timeout: 3 },
} as const;

/** The messaging verbs, as for Claude Code: submitting or cancelling jobs starts or stops paid work, so it still asks. */
export const CODEX_RULE_VERBS: readonly string[] = ["send", "inbox", "ack", "agents", "name", "sent"];

const RULES_MARKER = "# installed by cue setup: re-running it refreshes this file, cue setup --remove deletes it";

export function renderCodexRules(): string {
  const verbs = CODEX_RULE_VERBS.map((v) => JSON.stringify(v)).join(", ");
  return [
    RULES_MARKER,
    "# cue's agent messaging talks to the local cued over a Unix socket, which Codex's sandbox blocks.",
    `prefix_rule(pattern = ["cue", [${verbs}]], decision = "allow", justification = "cue agent messaging (local cued)")`,
    "",
  ].join("\n");
}

const HookSchema = z.looseObject({ type: z.string().optional(), command: z.string().optional() });
const GroupSchema = z.looseObject({ matcher: z.string().optional(), hooks: z.array(HookSchema).optional() });
const HooksFileSchema = z.looseObject({ hooks: z.record(z.string(), z.array(GroupSchema)).optional() });
type HooksFile = z.infer<typeof HooksFileSchema>;

/** A hook command cue installed for Codex: `cue codex-hook ...`, a path to cue, or `node .../cue.js codex-hook ...`. */
export function isCueCodexHook(command: string | undefined): boolean {
  return command !== undefined && /\bcue(\.js)?["']?\s+codex-hook\s+(session-start|session-end|ensure)\b/.test(command);
}

function configDir(ctx: SetupContext, scope: Scope): string {
  return scope === "user" ? codexHome(ctx.env) : join(ctx.root, ".codex");
}

function skillsDir(ctx: SetupContext): string {
  return ctx.scope === "user" ? join(ctx.home, ".agents", "skills") : join(ctx.root, ".agents", "skills");
}

function parseHooks(path: string, text: string | null): HooksFile {
  if (text === null || text.trim() === "") return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); fix it, then run cue setup again`);
  }
  const parsed = HooksFileSchema.safeParse(raw);
  if (!parsed.success || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${path} does not look like a Codex hooks file (expected an object with optional hooks); not changing it`);
  }
  return parsed.data;
}

function hasCueHooks(file: HooksFile): boolean {
  return Object.values(file.hooks ?? {}).some((groups) => groups.some((g) => (g.hooks ?? []).some((h) => isCueCodexHook(h.command))));
}

function withoutCue(file: HooksFile): HooksFile {
  if (file.hooks === undefined) return file;
  const hooks: Record<string, z.infer<typeof GroupSchema>[]> = {};
  for (const [event, groups] of Object.entries(file.hooks)) {
    const kept = groups
      .map((g) => (g.hooks === undefined ? g : { ...g, hooks: g.hooks.filter((h) => !isCueCodexHook(h.command)) }))
      .filter((g) => g.hooks === undefined || g.hooks.length > 0);
    if (kept.length > 0) hooks[event] = kept;
  }
  const { hooks: _old, ...rest } = file;
  return Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
}

/**
 * Cue's groups go last in each event. When they are already there unchanged the
 * file is left as it is, so the user's trust in them (keyed by position and
 * hash) stays valid.
 */
function withCue(file: HooksFile, cueCommand: string): HooksFile {
  const out = withoutCue(file);
  const all = { ...(out.hooks ?? {}) };
  for (const [event, { arg, timeout }] of Object.entries(HOOK_EVENTS)) {
    all[event] = [...(all[event] ?? []), { hooks: [{ type: "command", command: `${cueCommand} codex-hook ${arg}`, timeout }] }];
  }
  return { ...out, hooks: all };
}

const render = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
}

/** Codex is on this machine: `codex` on PATH, or a Codex home exists. */
export function codexPresent(ctx: Pick<SetupContext, "env">): boolean {
  return onPath("codex", ctx.env) || existsSync(codexHome(ctx.env));
}

export const codexInstaller: HarnessInstaller = {
  id: "codex",
  label: "Codex",
  plan(ctx: SetupContext): SetupPlan {
    if (ctx.scope === "local") {
      if (!ctx.explicit) return { changes: [], warnings: [], notes: [], skipped: "Codex has no local scope; use --scope project or user" };
      throw new Error("Codex has no machine-local project settings; use --scope project (shared through git) or --scope user");
    }
    if (!ctx.explicit && !ctx.remove && !codexPresent(ctx)) {
      return { changes: [], warnings: [], notes: [], skipped: "Codex not found (no codex on PATH, no Codex home); --harness codex sets it up anyway" };
    }
    const changes: FileChange[] = [];
    const warnings: string[] = [];
    const notes: string[] = [];
    const dir = configDir(ctx, ctx.scope);

    // Hooks.
    const path = join(dir, "hooks.json");
    const before = readText(path);
    const file = parseHooks(path, before);
    let installHooks = !ctx.remove;
    if (installHooks && !ctx.force && !hasCueHooks(file)) {
      const inRepo = existsSync(join(ctx.root, ".git"));
      const other: Scope = ctx.scope === "user" ? "project" : "user";
      const otherPath = join(configDir(ctx, other), "hooks.json");
      if ((other === "user" || inRepo) && resolve(otherPath) !== resolve(path)) {
        let there = false;
        try {
          there = hasCueHooks(parseHooks(otherPath, readText(otherPath)));
        } catch {
          there = false;
        }
        if (there) {
          installHooks = false;
          warnings.push(`cue's hooks are already in ${otherPath}; not adding them here too, or every thread would register twice (--force adds them anyway)`);
        }
      }
    }
    // Already installed with this command, last in each event: leave the file byte for byte, so
    // the user's trust in those hooks stays valid.
    const keep = !ctx.remove && sameCueHooks(file, ctx.cueCommand);
    const next = ctx.remove ? withoutCue(file) : installHooks && !keep ? withCue(file, ctx.cueCommand) : file;
    const original: unknown = before === null || before.trim() === "" ? {} : JSON.parse(before);
    if (canonical(original) !== canonical(next)) {
      changes.push({ path, before, after: render(orderLike(next, original)), summary: ctx.remove ? "removed cue's hooks" : "SessionStart, UserPromptSubmit and SessionEnd hooks" });
    }

    // Rules: a file of cue's own.
    const rulesPath = join(dir, "rules", "cue.rules");
    const rules = readText(rulesPath);
    if (ctx.remove) {
      if (rules !== null) {
        if (rules.includes(RULES_MARKER)) changes.push({ path: rulesPath, before: rules, after: null, summary: "removed cue's rules" });
        else warnings.push(`${rulesPath} was not written by cue setup; left in place`);
      }
    } else if (rules !== null && !rules.includes(RULES_MARKER) && !ctx.force) {
      warnings.push(`${rulesPath} exists and was not written by cue setup; left in place (--force replaces it)`);
    } else if (rules !== renderCodexRules()) {
      changes.push({ path: rulesPath, before: rules, after: renderCodexRules(), summary: `allow cue ${CODEX_RULE_VERBS.join("|")} outside the sandbox` });
    }

    // Skills.
    for (const skill of CUE_SKILLS) {
      const skillFile = join(skillsDir(ctx), skill.name, "SKILL.md");
      const current = readText(skillFile);
      if (ctx.remove) {
        if (current === null) continue;
        if (!current.includes(SKILL_MARKER)) warnings.push(`${skillFile} was not written by cue setup; left in place`);
        else changes.push({ path: skillFile, before: current, after: null, summary: `removed skill ${skill.name}` });
        continue;
      }
      if (current !== null && !current.includes(SKILL_MARKER) && !ctx.force) {
        warnings.push(`${skillFile} exists and was not written by cue setup; left in place (--force replaces it)`);
        continue;
      }
      const text = renderSkill(skill);
      if (current !== text) changes.push({ path: skillFile, before: current, after: text, summary: `skill ${skill.name}` });
    }

    if (!ctx.remove) {
      if (resolveCodexBin(ctx.env) === null) warnings.push("cue cannot find the native codex binary that delivers messages (codex queue); set CUE_CODEX_BIN to its absolute path in the environment Codex runs in");
      if (ctx.scope === "project") notes.push("Project scope is shared through git: Codex loads it only in trusted projects, and everyone who opens this repo in Codex runs the hooks (without a local cued they only print that messaging is off).");
      notes.push("Codex runs new or changed hooks only after you trust them: open /hooks in Codex and trust cue's SessionStart, UserPromptSubmit and SessionEnd hooks.");
      notes.push("Start or restart Codex sessions to pick this up. Messaging also needs a cued running on this machine, as the same user, and Codex 0.179 or later (codex queue).");
    }
    return { changes, warnings, notes };
  },
};

/** The cue hooks in `file` are exactly the ones `withCue` would write for `cueCommand`, each last in its event. */
function sameCueHooks(file: HooksFile, cueCommand: string): boolean {
  for (const [event, { arg, timeout }] of Object.entries(HOOK_EVENTS)) {
    const groups = file.hooks?.[event] ?? [];
    const last = groups[groups.length - 1];
    const hook = last?.hooks?.[0];
    if (last === undefined || last.hooks?.length !== 1 || last.matcher !== undefined || hook === undefined) return false;
    if (hook.command !== `${cueCommand} codex-hook ${arg}` || hook["timeout"] !== timeout || hook.type !== "command") return false;
    const cueGroups = groups.filter((g) => (g.hooks ?? []).some((h) => isCueCodexHook(h.command)));
    if (cueGroups.length !== 1) return false;
  }
  return true;
}
