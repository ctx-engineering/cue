import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const PushedSchema = z.object({ event: z.literal("message"), message: z.looseObject({ id: z.string() }), text: z.string() });
const ReplySchema = z.object({ id: z.number(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() });

/** Where `cued` and `cue` meet locally unless `messaging.socket` / `CUE_AGENT_SOCKET` say otherwise. */
export function defaultAgentSocket(): string {
  return join(homedir(), ".cue", "agent.sock");
}

/** A message pushed to an attached connection. */
export type PushedMessage = z.infer<typeof PushedSchema>;

export interface AgentSocketClient {
  /** One call; rejects with the daemon's error message. */
  request(method: string, params?: unknown): Promise<unknown>;
  /** Messages pushed after `attach`. */
  onMessage(handler: (m: PushedMessage) => void): void;
  /** Resolves when the connection closes. */
  readonly closed: Promise<void>;
  close(): void;
}

/** Thrown when nothing serves the agent socket (cued not running, or messaging off). */
export class AgentSocketUnavailable extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    super(`no cued serves the agent socket ${path} (${cause instanceof Error ? cause.message : String(cause)})`);
    this.name = "AgentSocketUnavailable";
  }
}

/** Connects to `cued`'s local agent socket (see `startAgentSocket`). */
export function connectAgentSocket(path: string, options: { timeoutMs?: number } = {}): Promise<AgentSocketClient> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  return new Promise((resolve, reject) => {
    const sock: Socket = connect(path);
    sock.setEncoding("utf8");
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    const handlers: ((m: PushedMessage) => void)[] = [];
    let next = 1;
    let buffer = "";
    let connected = false;
    let closedResolve: () => void = () => undefined;
    const closed = new Promise<void>((r) => (closedResolve = r));

    sock.on("data", (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim() === "") continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const pushed = PushedSchema.safeParse(raw);
        if (pushed.success) {
          for (const h of handlers) h(pushed.data);
          continue;
        }
        const parsed = ReplySchema.safeParse(raw);
        if (!parsed.success) continue;
        const msg = parsed.data;
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? "request failed"));
      }
    });
    sock.on("close", () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("agent socket closed"));
      }
      pending.clear();
      closedResolve();
    });
    sock.once("error", (err) => {
      if (!connected) reject(new AgentSocketUnavailable(path, err));
    });
    sock.once("connect", () => {
      connected = true;
      sock.on("error", () => undefined);
      resolve({
        request(method: string, params?: unknown): Promise<unknown> {
          const id = next++;
          return new Promise<unknown>((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`agent socket: ${method} timed out`));
            }, timeoutMs);
            pending.set(id, { resolve: res, reject: rej, timer });
            sock.write(`${JSON.stringify({ id, method, params: params ?? {} })}\n`);
          });
        },
        onMessage: (h) => handlers.push(h),
        closed,
        close: () => sock.destroy(),
      });
    });
  });
}
