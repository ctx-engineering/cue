import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { readText, type FileChange, type HarnessInstaller, type Scope, type SetupContext, type SetupPlan } from "./plan.js";
import { CUE_SKILLS, renderSkill, SKILL_MARKER } from "./skills.js";

/**
 * Claude Code: SessionStart/SessionEnd hooks that register the session for cue
 * messaging, a UserPromptSubmit hook that reconnects it if its cued lost it (a
 * restart, or cued started after the session), allow rules for the messaging
 * verbs, and cue's skills.
 *
 * Scopes follow Claude Code's own: user (`$CLAUDE_CONFIG_DIR`, default
 * `~/.claude`), project (`.claude/settings.json`, shared through git) and local
 * (`.claude/settings.local.json`, this machine only). Skills go to the scope's
 * `skills/` folder; local scope uses the project's `.claude/skills/`.
 */

/** Messaging only: submitting or cancelling jobs starts or stops paid work, so it still asks. */
export const CLAUDE_ALLOW_RULES: readonly string[] = ["send", "inbox", "ack", "agents", "name", "sent"].map((verb) => `Bash(cue ${verb}:*)`);

const HOOK_EVENTS = { SessionStart: "session-start", SessionEnd: "session-end", UserPromptSubmit: "ensure" } as const;

const HookSchema = z.looseObject({ type: z.string().optional(), command: z.string().optional() });
const GroupSchema = z.looseObject({ matcher: z.string().optional(), hooks: z.array(HookSchema).optional() });
const SettingsSchema = z.looseObject({
  hooks: z.record(z.string(), z.array(GroupSchema)).optional(),
  permissions: z.looseObject({ allow: z.array(z.string()).optional() }).optional(),
});
type Settings = z.infer<typeof SettingsSchema>;

/** A hook command cue installed: `cue claude-hook ...`, `/path/to/cue claude-hook ...` or `node .../cue.js claude-hook ...`. */
export function isCueHook(command: string | undefined): boolean {
  return command !== undefined && /\bcue(\.js)?["']?\s+claude-hook\s+(session-start|session-end|ensure)\b/.test(command);
}

export function claudeConfigDir(ctx: Pick<SetupContext, "env" | "home">): string {
  const dir = ctx.env["CLAUDE_CONFIG_DIR"];
  return dir !== undefined && dir !== "" ? dir : join(ctx.home, ".claude");
}

function settingsPath(ctx: SetupContext, scope: Scope): string {
  if (scope === "user") return join(claudeConfigDir(ctx), "settings.json");
  return join(ctx.root, ".claude", scope === "project" ? "settings.json" : "settings.local.json");
}

function skillsDir(ctx: SetupContext): string {
  return ctx.scope === "user" ? join(claudeConfigDir(ctx), "skills") : join(ctx.root, ".claude", "skills");
}

function parseSettings(path: string, text: string | null): Settings {
  if (text === null || text.trim() === "") return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); fix it, then run cue setup again`);
  }
  const parsed = SettingsSchema.safeParse(raw);
  if (!parsed.success || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${path} does not look like Claude Code settings (expected an object with optional hooks and permissions); not changing it`);
  }
  return parsed.data;
}

function hasCueHooks(settings: Settings): boolean {
  return Object.values(settings.hooks ?? {}).some((groups) => groups.some((g) => (g.hooks ?? []).some((h) => isCueHook(h.command))));
}

/** Settings without any cue hook or cue allow rule; empty groups, events and objects dropped. */
function withoutCue(settings: Settings): Settings {
  const out: Settings = { ...settings };
  if (settings.hooks !== undefined) {
    const hooks: Record<string, z.infer<typeof GroupSchema>[]> = {};
    for (const [event, groups] of Object.entries(settings.hooks)) {
      const kept = groups
        .map((g) => (g.hooks === undefined ? g : { ...g, hooks: g.hooks.filter((h) => !isCueHook(h.command)) }))
        .filter((g) => g.hooks === undefined || g.hooks.length > 0);
      if (kept.length > 0) hooks[event] = kept;
    }
    if (Object.keys(hooks).length > 0) out.hooks = hooks;
    else delete out.hooks;
  }
  if (settings.permissions?.allow !== undefined) {
    const allow = settings.permissions.allow.filter((r) => !CLAUDE_ALLOW_RULES.includes(r));
    const { allow: _old, ...rest } = settings.permissions;
    const permissions = allow.length === 0 ? rest : { ...rest, allow };
    if (Object.keys(permissions).length > 0) out.permissions = permissions;
    else delete out.permissions;
  }
  return out;
}

function withCue(settings: Settings, cueCommand: string, hooks: boolean): Settings {
  // Without hooks, only the allow rules are refreshed; hooks already here stay.
  const out = hooks ? withoutCue(settings) : { ...withoutCue(settings), ...(settings.hooks === undefined ? {} : { hooks: settings.hooks }) };
  if (hooks) {
    const all = { ...(out.hooks ?? {}) };
    for (const [event, arg] of Object.entries(HOOK_EVENTS)) {
      all[event] = [...(all[event] ?? []), { hooks: [{ type: "command", command: `${cueCommand} claude-hook ${arg}` }] }];
    }
    out.hooks = all;
  }
  const allow = [...(out.permissions?.allow ?? []), ...CLAUDE_ALLOW_RULES];
  out.permissions = { ...(out.permissions ?? {}), allow };
  return out;
}

const render = (settings: unknown) => `${JSON.stringify(settings, null, 2)}\n`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `value` with object keys in the order `template` had them (new keys last), so a merge doesn't reshuffle the user's file. */
export function orderLike(value: unknown, template: unknown): unknown {
  if (Array.isArray(value)) return value.map((v, i) => orderLike(v, Array.isArray(template) ? template[i] : undefined));
  if (!isRecord(value)) return value;
  const t = isRecord(template) ? template : {};
  const keys = [...Object.keys(t).filter((k) => k in value), ...Object.keys(value).filter((k) => !(k in t))];
  return Object.fromEntries(keys.map((k) => [k, orderLike(value[k], t[k])]));
}

/** JSON with sorted keys: equal for equal content, whatever the key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => (isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
}

export const claudeInstaller: HarnessInstaller = {
  id: "claude",
  label: "Claude Code",
  plan(ctx: SetupContext): SetupPlan {
    const changes: FileChange[] = [];
    const warnings: string[] = [];
    const notes: string[] = [];

    // Settings: hooks and allow rules.
    const path = settingsPath(ctx, ctx.scope);
    const before = readText(path);
    const settings = parseSettings(path, before);
    let installHooks = !ctx.remove;
    // Hooks already in this scope are refreshed in place; only a new install checks the other scopes.
    if (installHooks && !ctx.force && !hasCueHooks(settings)) {
      // Project and local settings exist only inside a repository. From a folder that is not one
      // (the home folder, say), <dir>/.claude can be a Claude config directory, not a project.
      const inRepo = existsSync(join(ctx.root, ".git"));
      const elsewhere = (["user", "project", "local"] as const)
        .filter((s) => s !== ctx.scope && (s === "user" || inRepo))
        .map((s) => settingsPath(ctx, s))
        .filter((p) => resolve(p) !== resolve(path))
        .filter((p) => {
          try {
            return hasCueHooks(parseSettings(p, readText(p)));
          } catch {
            return false;
          }
        });
      if (elsewhere.length > 0) {
        installHooks = false;
        warnings.push(`cue's hooks are already in ${elsewhere.join(", ")}; not adding them here too, or every session would register twice (--force adds them anyway)`);
      }
    }
    const next = ctx.remove ? withoutCue(settings) : withCue(settings, ctx.cueCommand, installHooks);
    const original: unknown = before === null || before.trim() === "" ? {} : JSON.parse(before);
    const after = render(orderLike(next, original));
    const unchanged = before !== null && before.trim() !== "" && canonical(original) === canonical(next);
    if (!unchanged && !(before === null && ctx.remove)) {
      changes.push({
        path,
        before,
        after,
        summary: ctx.remove
          ? "removed cue's hooks and allow rules"
          : `${installHooks ? "SessionStart, SessionEnd and UserPromptSubmit hooks; " : ""}allow ${CLAUDE_ALLOW_RULES.join(", ")}`,
      });
    }

    // Skills.
    for (const skill of CUE_SKILLS) {
      const file = join(skillsDir(ctx), skill.name, "SKILL.md");
      const current = readText(file);
      if (ctx.remove) {
        if (current === null) continue;
        if (!current.includes(SKILL_MARKER)) warnings.push(`${file} was not written by cue setup; left in place`);
        else changes.push({ path: file, before: current, after: null, summary: `removed skill ${skill.name}` });
        continue;
      }
      if (current !== null && !current.includes(SKILL_MARKER) && !ctx.force) {
        warnings.push(`${file} exists and was not written by cue setup; left in place (--force replaces it)`);
        continue;
      }
      const text = renderSkill(skill);
      if (current !== text) changes.push({ path: file, before: current, after: text, summary: `skill ${skill.name}` });
    }

    if (!ctx.remove) {
      if (ctx.scope === "project") notes.push("Project scope is shared through git: everyone who opens this repo in Claude Code runs the hooks (without a local cued they only print that messaging is off).");
      notes.push("Start or restart Claude Code sessions to pick this up. Messaging also needs a cued running on this machine, as the same user.");
    }
    return { changes, warnings, notes };
  },
};
