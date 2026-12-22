import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { MessageRecord } from "@cue/store";
import type { SinkSpec } from "./sink-spec.js";
import type { DeliveryOutcome, SessionSink } from "./sink.js";

/**
 * Delivery into a Codex thread with `codex queue --thread <id> --message <text>`
 * (Codex CLI 0.179). Codex persists the message in the thread's queue: an idle
 * session starts a turn with it at once, a busy one right after its current
 * turn, and a thread nobody has open runs it when it is resumed. So a zero exit
 * is the ack. The message shows up as a user turn; the session's hooks tell the
 * model that signed `[cue …]` turns come from peer agents.
 *
 * Unlike Claude Code there is no per-session process to watch: by default
 * Codex runs threads, hooks and shell commands in one shared app-server daemon.
 * A session is live from its SessionStart hook until its SessionEnd hook, which
 * Codex fires on exit for every thread the process held.
 */

type CodexSpec = Extract<SinkSpec, { kind: "codex" }>;

/**
 * Larger messages are not put on the command line (Linux caps one argument at
 * 128 KiB); the session gets a notice to read the message with `cue inbox`.
 */
export const CODEX_INLINE_LIMIT = 96 * 1024;

/** Why a saved Codex session cannot be restored after a cued restart, or `null` when it can. */
export function codexUnrestorableReason(spec: CodexSpec): string | null {
  if (!existsSync(spec.bin)) return `its codex binary ${spec.bin} is gone`;
  if (!existsSync(spec.transcriptPath)) return `its thread file ${spec.transcriptPath} is gone`;
  return null;
}

function queue(spec: CodexSpec, text: string, timeoutMs: number): Promise<{ code: number | string | null; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      spec.bin,
      ["queue", "--thread", spec.threadId, "--message", text],
      { env: { ...process.env, CODEX_HOME: spec.codexHome }, timeout: timeoutMs, maxBuffer: 1024 * 1024, cwd: "/" },
      (err, _stdout, stderr) => {
        if (err === null) resolve({ code: 0, stderr: String(stderr) });
        else resolve({ code: typeof err.code === "number" || typeof err.code === "string" ? err.code : 1, stderr: String(stderr) });
      },
    );
  });
}

/** The text put in the thread: the message, or a pointer to `cue inbox` when it is too large to pass inline. */
export function codexText(message: MessageRecord, text: string): { text: string; inline: boolean } {
  if (Buffer.byteLength(text, "utf8") <= CODEX_INLINE_LIMIT) return { text, inline: true };
  const head = text.split("\n", 1)[0] ?? `[cue ${message.id}]`;
  return {
    text: `${head}\n(This message is ${Buffer.byteLength(message.body, "utf8")} bytes, too long to deliver inline. Read it with cue inbox, then cue ack ${message.id}.)`,
    inline: false,
  };
}

export function createCodexSink(spec: CodexSpec, options: { timeoutMs: number }): SessionSink {
  let closed = false;
  return {
    kind: "codex",
    async deliver(message: MessageRecord, text: string): Promise<DeliveryOutcome> {
      if (closed) return "gone";
      const out = codexText(message, text);
      const r = await queue(spec, out.text, options.timeoutMs);
      if (r.code === 0) return out.inline ? "acked" : "sent";
      // The binary moved (Codex was upgraded) or the thread is unknown: drop the session; its
      // next prompt registers it again with the current binary.
      if (r.code === "ENOENT" || /no rollout found/i.test(r.stderr)) return "gone";
      return "failed";
    },
    alive: () => !closed,
    close: () => {
      closed = true;
    },
  };
}
