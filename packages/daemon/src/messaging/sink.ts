import type { MessageRecord } from "@cue/store";

/**
 * Outcome of one delivery attempt:
 * - `acked`: the session verifiably queued the message (Claude Code wrote the enqueue line).
 * - `sent`: handed over; the receiver acks it explicitly (`cue ack`).
 * - `failed`: the session is alive but did not take it; try again later.
 * - `gone`: the session is no longer reachable; drop it.
 */
export type DeliveryOutcome = "acked" | "sent" | "failed" | "gone";

/** Where a registered session's messages go. One delivery is in flight per sink at a time. */
export interface SessionSink {
  /** A short label for logs and `cue agents` (e.g. `claude`, `attach`). */
  readonly kind: string;
  deliver(message: MessageRecord, text: string): Promise<DeliveryOutcome>;
  /** False once the session is known to be gone (process exited, connection closed). */
  alive(): boolean;
  close(): void;
  /** A name the user gave the session since it registered (Claude Code `/rename`); `null` when none. */
  userName?(): string | null;
}

/**
 * The text a session receives. cue's header names the verified sender and
 * sits inside the harness's own peer framing, which already marks the text
 * as not from the user.
 */
export function renderMessage(m: MessageRecord): string {
  const from = m.fromAlias ?? (m.fromClient === null ? "an unidentified sender" : `client ${m.fromClient}`);
  const verified = m.fromClient === null ? "unverified" : `client ${m.fromClient}, verified by cue`;
  const replyTo = m.replyTo ?? m.fromAlias;
  const lines = [`[cue message ${m.id} to ${m.toAlias} from ${from} (${verified})]`, m.body];
  if (replyTo !== null) lines.push(`— reply: cue send ${replyTo} "<text>"`);
  return lines.join("\n");
}
