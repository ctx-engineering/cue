import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parsePublicKey } from "./auth.js";
import { TERMINAL_STATUSES } from "./job.js";

const HookSchema = z.object({
  /** Executable (absolute or on PATH) and its arguments. Run without a shell. */
  run: z.array(z.string().min(1)).min(1),
  timeoutSec: z.number().positive().default(300),
  /** For pre-run hooks: whether a failure fails the job (default) or is only recorded. */
  required: z.boolean().default(true),
});

const RateSchema = z.object({
  /** Max jobs started per window for this account. */
  jobs: z.number().int().positive(),
  windowSec: z.number().int().positive(),
});

const BudgetSchema = z.object({
  usd: z.number().positive(),
  windowSec: z.number().int().positive(),
});

const PoolSchema = z.object({
  /** Adapter id registered with the daemon, e.g. `claude`. */
  harness: z.string().min(1),
  /** Account / credential profile name. Pool key is `${harness}:${account}`. */
  account: z.string().min(1).default("default"),
  concurrency: z.number().int().positive().default(1),
  /** Executable to start. Defaults to the adapter's default (e.g. `claude`). */
  bin: z.array(z.string().min(1)).min(1).optional(),
  model: z.string().min(1).optional(),
  /** Extra environment for this pool's processes. Values are not logged. */
  env: z.record(z.string(), z.string()).default({}),
  /** Adapter-specific options, validated by the adapter itself. */
  options: z.record(z.string(), z.unknown()).default({}),
  rate: RateSchema.optional(),
  /** Spend cap: the pool pauses while finished jobs in the last `windowSec` cost `usd` or more. */
  budget: BudgetSchema.optional(),
  /** Overrides `safety.onDenial` for this pool. */
  onDenial: z.enum(["flag", "block"]).optional(),
  enabled: z.boolean().default(true),
  /** Node (`node.id`) whose daemon runs this pool's jobs. Default: the node reading the config. */
  node: z.string().min(1).optional(),
});

const RuleSchema = z.object({
  name: z.string().min(1),
  match: z
    .object({
      labels: z.array(z.string()).optional(),
      requester: z.array(z.string()).optional(),
      lane: z.array(z.string()).optional(),
      /** Verified client names (see `clients`). Unlike `requester`, a client can't claim another's name. */
      client: z.array(z.string()).optional(),
    })
    .default({}),
  /** Ordered pool keys (`harness:account`) or harness ids; the first available one wins. */
  use: z.array(z.string().min(1)).min(1),
});

/** An alias (`<client>/<name>`) or an alias prefix ending in `*`. */
const AliasPatternSchema = z.string().regex(/^(\*|[a-z0-9][a-z0-9._-]{0,63}(\/([a-z0-9][a-z0-9._-]{0,63})?)?\*?)$/, "an alias or alias prefix ending in *");

/** Gateway verbs a client may be granted. `ping` is always allowed and never audited. */
export const CLIENT_VERBS = ["submit", "status", "list", "cancel", "logs", "events", "stats", "audit", "send", "receive", "sent"] as const;
export type ClientVerb = (typeof CLIENT_VERBS)[number];

const ClientSchema = z.object({
  /** Raw Ed25519 public key, base64url (`cue keygen` prints it). */
  publicKey: z.string().min(1),
  verbs: z.array(z.enum(CLIENT_VERBS)).min(1).default(["submit", "status", "list", "cancel", "logs", "events"]),
  /** `own`: status, list, logs, events and cancel only see this client's jobs. `all`: every job. */
  scope: z.enum(["own", "all"]).default("own"),
  /** Lanes this client may submit to. Omitted: any lane, or none. */
  lanes: z.array(z.string().min(1)).min(1).optional(),
  /** Lane applied when a submission names none. */
  defaultLane: z.string().min(1).optional(),
  /** Pool keys or harness ids this client's jobs may run on. Omitted: any. */
  pools: z.array(z.string().min(1)).min(1).optional(),
  /** Most unfinished (queued, leased or running) jobs this client may have at once. */
  maxActive: z.number().int().positive().optional(),
  /** Upper bound for this client's `maxMinutes`, on top of `limits.maxMaxMinutes`. */
  maxMinutes: z.number().positive().optional(),
  /**
   * Agent messaging: aliases this client's agents may hold, and read the inbox of
   * (`receive`). Exact aliases or prefixes ending in `*`. Default: `<client>/*`.
   */
  agents: z.array(AliasPatternSchema).min(1).optional(),
  /** Aliases this client may `send` to. Omitted: any. */
  sendTo: z.array(AliasPatternSchema).min(1).optional(),
});

/** Agent messaging between long-lived harness sessions hosted by `cued`. */
const MessagingSchema = z
  .object({
    enabled: z.boolean().default(true),
    /**
     * The client that sessions on this host act as, through the local agent socket.
     * Required when `clients` are configured; without clients it defaults to the node id.
     */
    client: z.string().min(1).optional(),
    /** Local agent socket. Default `~/.cue/agent.sock`. Mode 0600: only the daemon's OS user can use it. */
    socket: z.string().min(1).optional(),
    /** Largest message body, in bytes of UTF-8. */
    maxBytes: z.number().int().positive().max(1_000_000).default(65_536),
    /** How long a delivered message may go unacked before it is delivered again. */
    redeliverAfterSec: z.number().positive().default(120),
    /** Delivery attempts before an unacked message becomes `undeliverable`. */
    maxDeliveries: z.number().int().positive().default(5),
    /** How long a session may take to queue a delivered message before the attempt counts as failed. */
    ackTimeoutSec: z.number().positive().default(10),
    /**
     * A Codex session counts as online for this long after its last user prompt. Codex keeps
     * threads loaded in its shared daemon after the terminal closes, so cue cannot see a session
     * end; past this window its messages wait in cue until the next prompt in that thread,
     * instead of running as unattended background turns.
     */
    codexActiveMinutes: z.number().positive().default(30),
    /** A released alias stays reserved for its agent this long before another agent may take it. */
    aliasReserveDays: z.number().nonnegative().default(30),
  })
  .prefault({});

/** When a notifier fires: any terminal status, one status, or a finished job with flags. */
export const NOTIFY_ON = ["terminal", ...TERMINAL_STATUSES, "flagged"] as const;
const NotifyOnSchema = z.array(z.enum(NOTIFY_ON)).min(1).default(["terminal"]);

const NotifierSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("webhook"),
    url: z.url(),
    /** Extra request headers (e.g. authorization). Values are never logged. */
    headers: z.record(z.string(), z.string()).default({}),
    on: NotifyOnSchema,
    timeoutSec: z.number().positive().default(10),
  }),
  z.object({
    kind: z.literal("command"),
    /** Run without a shell, with the hook environment (`CUE_HOOK=notify`, `CUE_RESULT_JSON`, ...). */
    run: z.array(z.string().min(1)).min(1),
    on: NotifyOnSchema,
    timeoutSec: z.number().positive().default(30),
  }),
]);

export const CueConfigSchema = z.object({
  /** Where the SQLite file and per-job folders live. */
  dataDir: z.string().min(1).default(".cue-data"),
  node: z
    .object({
      id: z.string().min(1).default("cued"),
      /** libeam base port: rpc=port, pub=port+1, gossip(udp)=port+2. */
      port: z.number().int().min(1024).max(65530).default(47100),
      bindAddress: z.string().default("127.0.0.1"),
      advertiseAddress: z.string().optional(),
      gossipIntervalMs: z.number().int().positive().default(200),
    })
    .prefault({}),
  /**
   * Several daemons sharing one queue (M5). Omitted: this node is a cluster of
   * one. Use the same `cluster` and `pools` on every node; each daemon runs only
   * the pools bound to its own `node.id`.
   */
  cluster: z
    .object({
      /** `node.id` of the lease authority: the only node that grants, renews and reclaims leases. */
      hub: z.string().min(1),
      /** Gossip addresses (`host:port+2`) of other daemons to join through. */
      peers: z.array(z.string().min(1)).default([]),
      /** How often each daemon pulls missing history rows from its peers. */
      syncIntervalMs: z.number().int().positive().default(500),
      /** How long a lease call to the hub may take before it counts as unreachable. */
      leaseTimeoutMs: z.number().int().positive().default(5000),
    })
    .optional(),
  limits: z
    .object({
      defaultMaxMinutes: z.number().positive().default(60),
      maxMaxMinutes: z.number().positive().default(240),
      leaseTtlSec: z.number().int().positive().default(30),
      maxAttempts: z.number().int().positive().default(3),
      tickMs: z.number().int().positive().default(500),
    })
    .prefault({}),
  isolation: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("process-group") }),
      z.object({
        kind: z.literal("systemd-scope"),
        memoryMax: z.string().default("4G"),
        cpuQuota: z.string().default("200%"),
        tasksMax: z.number().int().positive().default(512),
      }),
    ])
    .default({ kind: "process-group" }),
  /** May be empty on a node that only hosts agent sessions. */
  pools: z.array(PoolSchema),
  lanes: z.record(z.string(), z.object({ concurrency: z.number().int().positive(), enabled: z.boolean().default(true) })).default({}),
  routing: z.array(RuleSchema).default([]),
  hooks: z
    .object({
      preRun: z.array(HookSchema).default([]),
      postRun: z.array(HookSchema).default([]),
      onComplete: z.array(HookSchema).default([]),
    })
    .prefault({}),
  notify: z.array(NotifierSchema).default([]),
  /**
   * Known clients by name. When any are configured every Gateway call must be
   * signed by one of them; with none the Gateway accepts unsigned calls.
   */
  clients: z.record(z.string().regex(/^[A-Za-z0-9._@-]{1,200}$/), ClientSchema).default({}),
  auth: z
    .object({
      /** Accepted difference between a request's timestamp and the daemon's clock. */
      clockSkewSec: z.number().int().positive().max(3600).default(60),
    })
    .prefault({}),
  safety: z
    .object({
      /**
       * What a permission denial inside the harness does to the job: `flag` adds the
       * `permission-denied` flag and keeps the status; `block` ends the job as `blocked`.
       */
      onDenial: z.enum(["flag", "block"]).default("flag"),
    })
    .prefault({}),
  messaging: MessagingSchema,
});

export type CueConfig = z.infer<typeof CueConfigSchema>;
export type CueConfigInput = z.input<typeof CueConfigSchema>;
export type PoolConfig = CueConfig["pools"][number];
export type HookConfig = CueConfig["hooks"]["preRun"][number];
export type RuleConfig = CueConfig["routing"][number];
export type NotifierConfig = CueConfig["notify"][number];
export type ClientConfig = CueConfig["clients"][string];
export type MessagingConfig = CueConfig["messaging"];

/**
 * The client this node's local agent sessions act as: `messaging.client`, or the
 * node id when no clients are configured. `null` when messaging is off, or when
 * clients are configured and none is named.
 */
export function messagingClient(config: Pick<CueConfig, "node" | "clients" | "messaging">): string | null {
  if (!config.messaging.enabled) return null;
  if (config.messaging.client !== undefined) return config.messaging.client;
  return Object.keys(config.clients).length === 0 ? config.node.id : null;
}

export function poolKey(pool: Pick<PoolConfig, "harness" | "account">): string {
  return `${pool.harness}:${pool.account}`;
}

/** Node whose daemon runs `pool`'s jobs. */
export function poolNode(config: Pick<CueConfig, "node">, pool: Pick<PoolConfig, "node">): string {
  return pool.node ?? config.node.id;
}

/** The lease authority: `cluster.hub`, or this node when there is no cluster. */
export function hubNode(config: Pick<CueConfig, "node" | "cluster">): string {
  return config.cluster?.hub ?? config.node.id;
}

/**
 * How long before its lease could expire a runner that can't renew stops its harness:
 * one lease call's timeout (a renewal may block that long) plus two ticks. Zero without
 * a cluster, where every lease call is local.
 */
export function fenceMargin(config: Pick<CueConfig, "cluster" | "limits">): number {
  return config.cluster === undefined ? 0 : config.cluster.leaseTimeoutMs + 2 * config.limits.tickMs;
}

export function parseConfig(input: unknown): CueConfig {
  const config = CueConfigSchema.parse(input);
  const keys = config.pools.map(poolKey);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) throw new Error(`duplicate pool ${dup}`);
  // A runner renews at half the TTL and, if it can't, stops its job a fence margin before the
  // TTL. At least one tick must separate the two, or a late renewal tick would already be past
  // the fence and a healthy job would stop itself.
  if (config.cluster !== undefined && fenceMargin(config) > (config.limits.leaseTtlSec * 1000) / 2 - config.limits.tickMs) {
    throw new Error(
      `cluster.leaseTimeoutMs plus three ticks (${fenceMargin(config) + config.limits.tickMs} ms) must be at most half of limits.leaseTtlSec (${config.limits.leaseTtlSec} s), so a runner cut off from the hub stops its job before the lease expires`,
    );
  }
  if (config.cluster === undefined) {
    const remote = config.pools.find((p) => poolNode(config, p) !== config.node.id);
    if (remote) throw new Error(`pool ${poolKey(remote)} runs on node ${remote.node ?? ""}, but no cluster is configured`);
  }
  const seen = new Map<string, string>();
  for (const [name, client] of Object.entries(config.clients)) {
    try {
      parsePublicKey(client.publicKey);
    } catch (err) {
      throw new Error(`client ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const other = seen.get(client.publicKey);
    if (other !== undefined) throw new Error(`clients ${other} and ${name} share a public key`);
    seen.set(client.publicKey, name);
    if (client.defaultLane !== undefined && client.lanes !== undefined && !client.lanes.includes(client.defaultLane)) {
      throw new Error(`client ${name}: defaultLane ${client.defaultLane} is not in its lanes`);
    }
  }
  const mc = config.messaging.client;
  if (mc !== undefined && Object.keys(config.clients).length > 0 && config.clients[mc] === undefined) {
    throw new Error(`messaging.client ${mc} is not a configured client`);
  }
  return config;
}

export function loadConfig(path: string): CueConfig {
  return parseConfig(parseYaml(readFileSync(path, "utf8")));
}
