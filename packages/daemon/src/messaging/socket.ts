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

export function agentSocketPath(config: CueConfig): string {
  return config.messaging.socket ?? defaultAgentSocket();
}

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
  }),
]);
export type SinkSpec = z.infer<typeof SinkSpecSchema>;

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

  await claimPath(path);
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
      case "register": {
        const input = RegisterInputSchema.extend({ sink: SinkSpecSchema }).parse(p);
        return messaging.register(principal(undefined), { ...input, pid: input.pid ?? input.sink.pid }, options.sinks(input.sink));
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
