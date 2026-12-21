import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { z } from "zod";
import { SinkSpecSchema, type SinkSpec } from "./sink-spec.js";

/**
 * A registered session that cued can rebuild after a restart: what its
 * `register` call carried, minus anything that could rename it. Only sinks
 * that are plain data (Claude Code sessions) are kept; an attached terminal
 * reconnects by itself.
 */
export const SessionRecordSchema = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().min(1),
  spec: SinkSpecSchema,
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

const FileSchema = z.object({ version: z.literal(1), sessions: z.array(z.unknown()) });

/**
 * The live sessions of one cued, in `<dataDir>/agent-sessions.json`. The file
 * holds each session's Claude Code messaging token, so it is written with mode
 * 0600 and never replicated: a token is only good on its own host.
 */
export interface SessionsFile {
  readonly path: string;
  /** The records in the file; a missing or unreadable file is empty, bad records are skipped. */
  load(): { records: SessionRecord[]; problems: string[] };
  /** Replaces the file atomically (temp file, fsync, rename). */
  save(records: readonly SessionRecord[]): void;
}

export function sessionsFile(path: string): SessionsFile {
  return {
    path,
    load() {
      if (!existsSync(path)) return { records: [], problems: [] };
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path, "utf8"));
      } catch (err) {
        return { records: [], problems: [`${path} is not JSON (${err instanceof Error ? err.message : String(err)}); starting with no sessions`] };
      }
      const file = FileSchema.safeParse(raw);
      if (!file.success) return { records: [], problems: [`${path} has an unknown format; starting with no sessions`] };
      const records: SessionRecord[] = [];
      const problems: string[] = [];
      for (const r of file.data.sessions) {
        const parsed = SessionRecordSchema.safeParse(r);
        if (parsed.success) records.push(parsed.data);
        else problems.push(`${path}: skipped a malformed session record`);
      }
      return { records, problems };
    },
    save(records) {
      const tmp = `${path}.tmp`;
      // A temp file left by a crash may have another mode; `mode` only applies to a new file.
      try {
        unlinkSync(tmp);
      } catch {
        // None left.
      }
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ version: 1, sessions: records }, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    },
  };
}

export type { SinkSpec };
