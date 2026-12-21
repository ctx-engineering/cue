import { z } from "zod";

/** How a registering harness session receives messages. */
export const SinkSpecSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("claude"),
    /** The Claude Code process; the session is gone when it exits. */
    pid: z.number().int().positive(),
    /** `CLAUDE_CODE_MESSAGING_SOCKET`. */
    socketPath: z.string().min(1),
    /** `CLAUDE_CODE_MESSAGING_TOKEN`. */
    token: z.string().min(1),
    /** The session transcript; its enqueue line is the ack. */
    transcriptPath: z.string().min(1),
    /** The Claude Code session id (as in the registry file). */
    sessionId: z.string().min(1),
    /** Claude Code's registry file for this process, for user-given names; optional. */
    registryPath: z.string().min(1).optional(),
    /**
     * The process start time from the registry file (`procStart`), when it had one. After a
     * cued restart, a session is restored only if its process still has this start time, so a
     * reused pid never receives another session's messages.
     */
    procStart: z.string().min(1).optional(),
  }),
]);
export type SinkSpec = z.infer<typeof SinkSpecSchema>;
