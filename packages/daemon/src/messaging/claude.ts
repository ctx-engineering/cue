import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { connect } from "node:net";
import { z } from "zod";
import type { CueConfig } from "@cue/core";
import type { MessageRecord } from "@cue/store";
import type { SinkFactory } from "./socket.js";
import type { SinkSpec } from "./sink-spec.js";
import type { DeliveryOutcome, SessionSink } from "./sink.js";
import { codexUnrestorableReason, createCodexSink } from "./codex.js";

/**
 * Delivery into a live Claude Code session through its per-session inbox
 * socket (`CLAUDE_CODE_MESSAGING_SOCKET`). The wire format is not documented:
 * an auth line, then a stream-json user message. Claude Code wraps it as a
 * message from another session (never as user input), starts a turn when the
 * session is idle and folds it into the running turn when busy. The socket
 * never answers, so the ack is the `queue-operation` `enqueue` line Claude
 * Code writes to the session transcript when it accepts the message; a
 * message held or refused by `crossSessionInbound` writes no such line.
 * Checked on Claude Code 2.1.348 and 2.1.351 (Linux).
 */

/** Oldest Claude Code version this sink was checked against. */
export const CLAUDE_MIN_VERSION = "2.1.348";

const EnqueueLineSchema = z.object({ type: z.literal("queue-operation"), operation: z.literal("enqueue"), content: z.string() });

/** The fields cue reads from Claude Code's per-process registry (`<config dir>/sessions/<pid>.json`). Undocumented. */
export const ClaudeRegistrySchema = z.object({
  pid: z.number(),
  sessionId: z.string(),
  version: z.string(),
  name: z.string().optional(),
  nameSource: z.string().optional(),
  /** The process start time (clock ticks since boot on Linux); tells a reused pid apart. */
  procStart: z.union([z.string(), z.number()]).transform(String).optional(),
});
export type ClaudeRegistry = z.infer<typeof ClaudeRegistrySchema>;

/** `a >= b` for dotted numeric versions. */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10));
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return false;
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * Reads the registry file and returns it when it is usable: it parses, names
 * the expected pid and session, and comes from a version this code was
 * checked against. Anything else is `null`, and naming falls back to the
 * folder (hook data alone).
 */
export function readClaudeRegistry(path: string, expect: { pid: number; sessionId: string }): ClaudeRegistry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  const parsed = ClaudeRegistrySchema.safeParse(raw);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (r.pid !== expect.pid || r.sessionId !== expect.sessionId || !versionAtLeast(r.version, CLAUDE_MIN_VERSION)) return null;
  return r;
}

/**
 * Why a saved Claude session cannot be restored after a cued restart, or `null` when it can:
 * its process is alive, its messaging socket exists, and Claude Code's registry file (when
 * there is one) still names this pid, this session and the same process start time. A pid
 * reused by another process, a session cleared or resumed under a new id while cued was down,
 * or a process that exited all fail here; those sessions register again from their hooks.
 */
export function unrestorableReason(spec: Extract<SinkSpec, { kind: "claude" }>): string | null {
  if (!pidAlive(spec.pid)) return `process ${spec.pid} has exited`;
  if (!existsSync(spec.socketPath)) return `its messaging socket ${spec.socketPath} is gone`;
  if (spec.registryPath === undefined || !existsSync(spec.registryPath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(spec.registryPath, "utf8"));
  } catch {
    return null;
  }
  const r = ClaudeRegistrySchema.partial().safeParse(raw);
  if (!r.success) return null;
  if (r.data.pid !== undefined && r.data.pid !== spec.pid) return `the registry ${spec.registryPath} names another process`;
  if (r.data.sessionId !== undefined && r.data.sessionId !== spec.sessionId) return `process ${spec.pid} now runs session ${r.data.sessionId}`;
  if (spec.procStart !== undefined && r.data.procStart !== undefined && r.data.procStart !== spec.procStart) return `pid ${spec.pid} belongs to a newer process`;
  return null;
}

/** A name the user gave the session (`/rename`, `--name`); the automatic ones change and are ignored. */
export function userSessionName(r: ClaudeRegistry | null): string | null {
  if (r === null || r.name === undefined || r.name.trim() === "") return null;
  return r.nameSource === "user" ? r.name : null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

/** Writes one message to the session socket. Resolves `gone` when nothing listens there any more. */
function writeToSocket(spec: Extract<SinkSpec, { kind: "claude" }>, text: string, timeoutMs: number): Promise<"written" | "gone" | "failed"> {
  return new Promise((resolve) => {
    const sock = connect(spec.socketPath);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve("failed");
    }, timeoutMs);
    sock.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? "gone" : "failed");
    });
    sock.once("connect", () => {
      const lines = `${JSON.stringify({ type: "auth", token: spec.token })}\n${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
      sock.end(lines, () => {
        clearTimeout(timer);
        resolve("written");
      });
    });
  });
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Whether the transcript, from byte `from` on, has the enqueue line for `text`. */
function enqueuedSince(path: string, from: number, text: string): boolean {
  if (!existsSync(path)) return false;
  const size = fileSize(path);
  if (size <= from) return false;
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes('"queue-operation"')) continue;
      try {
        const parsed = EnqueueLineSchema.safeParse(JSON.parse(line));
        if (parsed.success && parsed.data.content === text) return true;
      } catch {
        // A line still being written.
      }
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export function createClaudeSink(spec: Extract<SinkSpec, { kind: "claude" }>, options: { ackTimeoutMs: number; pollMs?: number }): SessionSink {
  let closed = false;
  const pollMs = options.pollMs ?? 100;
  return {
    kind: "claude",
    async deliver(_message: MessageRecord, text: string): Promise<DeliveryOutcome> {
      if (closed || !pidAlive(spec.pid)) return "gone";
      const from = fileSize(spec.transcriptPath);
      const written = await writeToSocket(spec, text, options.ackTimeoutMs);
      if (written !== "written") return written;
      const until = Date.now() + options.ackTimeoutMs;
      while (Date.now() < until) {
        if (enqueuedSince(spec.transcriptPath, from, text)) return "acked";
        if (!pidAlive(spec.pid)) return "gone";
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return enqueuedSince(spec.transcriptPath, from, text) ? "acked" : "failed";
    },
    alive: () => !closed && pidAlive(spec.pid) && existsSync(spec.socketPath),
    close: () => {
      closed = true;
    },
    userName: () => (spec.registryPath === undefined ? null : userSessionName(readClaudeRegistry(spec.registryPath, { pid: spec.pid, sessionId: spec.sessionId }))),
  };
}

/** The production sink factory: Claude Code and Codex sessions, with the configured ack timeout. */
export function harnessSinkFactory(config: CueConfig): SinkFactory {
  const timeoutMs = config.messaging.ackTimeoutSec * 1000;
  const activeMs = config.messaging.codexActiveMinutes * 60_000;
  return (spec) => (spec.kind === "claude" ? createClaudeSink(spec, { ackTimeoutMs: timeoutMs }) : createCodexSink(spec, { timeoutMs, activeMs }));
}

/** Why a saved session of either harness cannot be restored, or `null`. */
export function sessionUnrestorableReason(spec: SinkSpec): string | null {
  return spec.kind === "claude" ? unrestorableReason(spec) : codexUnrestorableReason(spec);
}

/** The user-given name of a restored session: Claude Code's registry; Codex has none cue reads. */
export function restoredSessionName(spec: SinkSpec): string | null {
  if (spec.kind !== "claude" || spec.registryPath === undefined) return null;
  return userSessionName(readClaudeRegistry(spec.registryPath, { pid: spec.pid, sessionId: spec.sessionId }));
}
