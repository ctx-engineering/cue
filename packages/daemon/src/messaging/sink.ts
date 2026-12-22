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
  /** The session's user was active (a prompt); sinks that expire with inactivity start over. */
  touch?(): void;
  /** A name the user gave the session since it registered (Claude Code `/rename`); `null` when none. */
  userName?(): string | null;
}

/**
 * The text a session receives: a one-line cue signature, then the body.
 * The signature names the sender (verified unless it says otherwise) and the
 * id; it adds a reply address only when replies go somewhere other than the
 * sender. What messaging is and how to answer lives in the cue-messaging skill
 * and the SessionStart context, not in every message.
 */
export function renderMessage(m: MessageRecord): string {
  const from = m.fromAlias ?? (m.fromClient === null ? "an unknown sender" : `client ${m.fromClient}`);
  const notes: string[] = [];
  if (m.fromClient === null) notes.push("unverified");
  const replyTo = m.replyTo ?? m.fromAlias;
  if (replyTo === null) notes.push("no reply address");
  else if (replyTo !== m.fromAlias) notes.push(`reply to ${replyTo}`);
  const tail = notes.length === 0 ? "" : `, ${notes.join(", ")}`;
  return `[cue ${m.id} from ${from}${tail}]\n${m.body}`;
}
