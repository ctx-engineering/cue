import { execFile } from "node:child_process";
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
 * Codex runs threads, hooks and shell commands in one shared app-server daemon,
 * which keeps a thread loaded after its terminal closes. A session is live from
 * its SessionStart hook until its SessionEnd hook (fired when Codex itself ends
 * the thread) or until `activeMs` passes without a user prompt.
 */

type CodexSpec = Extract<SinkSpec, { kind: "codex" }>;

/**
 * Larger messages are not put on the command line (Linux caps one argument at
 * 128 KiB); the session gets a notice to read the message with `cue inbox`.
 */
export const CODEX_INLINE_LIMIT = 96 * 1024;

/**
 * Codex sessions are never restored after a cued restart. cue cannot tell whether a thread is
 * still open (no process to check), and a Codex that exited while cued was down could not
 * unregister: restoring it would ack every later message into a thread nobody reads. A live
 * session re-registers on its next user prompt (`ensure`); until then its messages
 * wait in cue's mailbox.
 */
export function codexUnrestorableReason(_spec: CodexSpec): string {
  return "Codex sessions reconnect on their next user prompt";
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

/**
 * `activeMs`: how long after its last user prompt the session counts as alive. Codex keeps a
 * thread loaded in its shared daemon after the terminal closes and fires no SessionEnd then, so
 * a message to a closed session would run as an unattended background turn. Past the window
 * the service drops the session; its messages wait until the next prompt re-registers it.
 */
export function createCodexSink(spec: CodexSpec, options: { timeoutMs: number; activeMs: number; now?: () => number }): SessionSink {
  const now = options.now ?? Date.now;
  let closed = false;
  let lastActive = now();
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
    alive: () => !closed && now() - lastActive < options.activeMs,
    touch: () => {
      lastActive = now();
    },
    close: () => {
      closed = true;
    },
  };
}
