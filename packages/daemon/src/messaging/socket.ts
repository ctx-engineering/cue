import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { defaultAgentSocket } from "./client.js";
import { z } from "zod";
import { messagingClient, type CueConfig } from "@cue/core";
import type { HistoryStore, MessageRecord } from "@cue/store";
import { GatewayError, type Caller } from "../auth.js";
import { errorMessage } from "../runtime.js";
import { AckInputSchema, InboxQuerySchema, RegisterInputSchema, SendInputSchema, type MessagingService, type Principal } from "./service.js";
import type { DeliveryOutcome, SessionSink } from "./sink.js";
import { restoredSessionName, sessionUnrestorableReason } from "./claude.js";
import { SinkSpecSchema, type SinkSpec } from "./sink-spec.js";
import type { SessionRecord, SessionsFile } from "./sessions-file.js";

export function agentSocketPath(config: CueConfig): string {
  return config.messaging.socket ?? defaultAgentSocket();
}

export { SinkSpecSchema, type SinkSpec } from "./sink-spec.js";

/** Builds the sink for a `register` call (the Claude socket sink in production, fakes in tests). */
export type SinkFactory = (spec: SinkSpec) => SessionSink;

const RequestSchema = z.object({ id: z.union([z.number(), z.string()]), method: z.string(), params: z.unknown().optional() });
const SessionRef = z.object({ session: z.string().min(1).max(200).optional() });

export interface AgentSocketOptions {
  readonly path: string;
  readonly config: CueConfig;
  readonly store: HistoryStore;
  readonly messaging: MessagingService;
  readonly sinks: SinkFactory;
  /** The saved sessions to restore before serving (the service saves them; see `persist`). */
  readonly sessionsFile?: SessionsFile;
  /** Why a saved session cannot be restored, or `null`. Default: the harness's own check (`sessionUnrestorableReason`). */
  readonly restorable?: (spec: SinkSpec) => string | null;
  /** The user-given name of a restored session, read fresh (default: from Claude Code's registry; none for Codex). */
  readonly sessionName?: (spec: SinkSpec) => string | null;
  /** Logs one line (default: stderr). */
  readonly log?: (line: string) => void;
}

export interface AgentSocket {
  readonly path: string;
  close(): Promise<void>;
}

const MAX_LINE = 2 * 1024 * 1024;

/**
 * Serves agent messaging to local sessions over a Unix socket (mode 0600, so
 * only the daemon's own OS user can connect). One JSON object per line:
 * requests `{id, method, params}`, replies `{id, ok, result | error}`, and on
 * an attached connection pushed `{event: "message", message, text}` lines.
 * Calls act as `messaging.client`, with that client's verbs and allow-lists.
 */
export async function startAgentSocket(options: AgentSocketOptions): Promise<AgentSocket> {
  const { path, config, store, messaging } = options;
  const client = messagingClient(config);
  if (client === null) throw new Error("messaging has no client to act as (set messaging.client)");
  const clientConfig = config.clients[client];
  const caller: Caller = clientConfig === undefined ? { kind: "open" } : { kind: "client", name: client, config: clientConfig };

  const log = options.log ?? ((line: string) => process.stderr.write(`cued messaging: ${line}\n`));
  await claimPath(path);
  if (options.sessionsFile !== undefined) restore(options.sessionsFile);
  const connections = new Set<Socket>();
  const server: Server = createServer((conn) => {
    connections.add(conn);
    conn.setEncoding("utf8");
    let buffer = "";
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE && !buffer.includes("\n")) {
        conn.destroy();
        return;
      }
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line !== "") handle(conn, line);
      }
    });
    conn.on("error", () => conn.destroy());
    conn.on("close", () => connections.delete(conn));
  });

  function reply(conn: Socket, payload: unknown): void {
    if (!conn.destroyed) conn.write(`${JSON.stringify(payload)}\n`);
  }

  function principal(session: string | undefined): Principal {
    const agent = session === undefined ? null : messaging.sessionAgent(session);
    if (session !== undefined && agent === null) throw new GatewayError(`session ${session} is not registered`);
    return { caller, client, ...(agent === null ? {} : { agent }) };
  }

  function audit(method: string, ok: boolean, reason: string | null): void {
    try {
      store.appendAudit({ client, method, ok, reason, jobId: null });
    } catch {
      // Auditing must not fail a served call.
    }
  }

  function call(conn: Socket, method: string, params: unknown): unknown {
    const p = params ?? {};
    switch (method) {
      case "ping":
        return { pong: true, client };
      case "register":
        return register(RegisterInputSchema.extend({ sink: SinkSpecSchema }).parse(p));
      case "ensure": {
        // A session's own check, on every prompt and before its cue commands: cheap when it is
        // live, a full register when cued lost it (a restart without a saved list, a session
        // that started while cued was down).
        const input = RegisterInputSchema.extend({ sink: SinkSpecSchema }).parse(p);
        if (messaging.isLive(input.sessionId)) {
          messaging.touch(input.sessionId);
          return { reconnected: false };
        }
        return { reconnected: true, ...register(input) };
      }
      case "attach": {
        // The connection itself is the sink: messages are pushed to it and acked with `ack`.
        const input = RegisterInputSchema.parse(p);
        return messaging.register(principal(undefined), input, streamSink(conn));
      }
      case "unregister": {
        messaging.unregister(z.object({ session: z.string().min(1) }).parse(p).session);
        return { ok: true };
      }
      case "send": {
        const input = SendInputSchema.merge(SessionRef).parse(p);
        try {
          const out = messaging.send(principal(input.session), input);
          audit("send", true, null);
          return out;
        } catch (err) {
          audit("send", false, errorMessage(err));
          throw err;
        }
      }
      case "inbox": {
        const input = InboxQuerySchema.merge(SessionRef).parse(p);
        return messaging.inbox(principal(input.session), input);
      }
      case "ack": {
        const input = AckInputSchema.merge(SessionRef).parse(p);
        return messaging.ack(principal(input.session), input);
      }
      case "name": {
        const input = z.object({ session: z.string().min(1), name: z.string().min(1).optional(), release: z.string().min(1).optional() }).parse(p);
        const pr = principal(input.session);
        if (pr.agent === undefined) throw new GatewayError(`session ${input.session} is not registered`);
        return messaging.rename(pr, pr.agent, input);
      }
      case "agents":
        return messaging.agents(principal(SessionRef.parse(p).session));
      case "whoami": {
        const pr = principal(z.object({ session: z.string().min(1) }).parse(p).session);
        if (pr.agent === undefined) throw new GatewayError("session is not registered");
        return messaging.agentView(pr.agent);
      }
      case "sent": {
        const input = SessionRef.extend({ limit: z.number().int().positive().max(1000).optional() }).parse(p);
        return messaging.sent(principal(input.session), input);
      }
      default:
        throw new GatewayError(`unknown method ${method}`);
    }
  }

  function register(input: z.infer<typeof RegisterInputSchema> & { sink: SinkSpec }) {
    const { sink, ...rest } = input;
    const record: SessionRecord = { sessionId: rest.sessionId, cwd: rest.cwd, spec: sink };
    const pid = rest.pid ?? (sink.kind === "claude" ? sink.pid : undefined);
    return messaging.register(principal(undefined), { ...rest, ...(pid === undefined ? {} : { pid }) }, options.sinks(sink), record);
  }

  /**
   * Re-registers the sessions saved before the last stop. Each keeps its agent (found by
   * session id), so no alias changes, and gets its backlog at once. Sessions that cannot be
   * restored are dropped from the list; they register again from their own hooks.
   */
  function restore(file: SessionsFile): void {
    const { records, problems } = file.load();
    for (const p of problems) log(p);
    const restorable = options.restorable ?? sessionUnrestorableReason;
    const nameOf = options.sessionName ?? restoredSessionName;
    let restored = 0;
    for (const r of records) {
      const reason = restorable(r.spec);
      if (reason !== null) {
        log(`not restoring session ${r.sessionId}: ${reason}`);
        continue;
      }
      try {
        const name = nameOf(r.spec);
        const pid = r.spec.kind === "claude" ? { pid: r.spec.pid } : {};
        messaging.register(principal(undefined), { sessionId: r.sessionId, cwd: r.cwd, ...pid, ...(name === null ? {} : { sessionName: name }) }, options.sinks(r.spec), r);
        restored++;
      } catch (err) {
        log(`not restoring session ${r.sessionId}: ${errorMessage(err)}`);
      }
    }
    if (records.length > 0) log(`restored ${restored} of ${records.length} saved session(s)`);
    // Writes the file again even when nothing came back, so dropped records do not linger.
    messaging.saveSessions();
  }

  function handle(conn: Socket, line: string): void {
    let id: number | string | null = null;
    try {
      const req = RequestSchema.parse(JSON.parse(line));
      id = req.id;
      reply(conn, { id, ok: true, result: call(conn, req.method, req.params) });
    } catch (err) {
      const message = err instanceof z.ZodError ? `invalid request: ${z.prettifyError(err)}` : errorMessage(err);
      reply(conn, { id, ok: false, error: message });
    }
  }

  function streamSink(conn: Socket): SessionSink {
    return {
      kind: "attach",
      deliver: async (message: MessageRecord, text: string): Promise<DeliveryOutcome> => {
        if (conn.destroyed) return "gone";
        reply(conn, { event: "message", message, text });
        return "sent";
      },
      alive: () => !conn.destroyed,
      close: () => undefined,
    };
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);

  return {
    path,
    async close() {
      for (const c of connections) c.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    },
  };
}

/** Creates the socket's folder (0700) and removes a stale socket file; refuses one another daemon still serves. */
async function claimPath(path: string): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (!existsSync(path)) return;
  const live = await new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
  if (live) throw new Error(`agent socket ${path} is served by another cued`);
  unlinkSync(path);
}
