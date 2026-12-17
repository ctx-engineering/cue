import { rmSync } from "node:fs";
import { createActor, type ActorRef } from "libeam";
import { z } from "zod";
import { fenceMargin, poolKey, TERMINAL_STATUSES, type HookConfig, type JobResult, type JobSpec, type PoolConfig, type TerminalStatus } from "@cue/core";
import type { HarnessEvent } from "@cue/harness";
import { StaleLeaseError, type Lease } from "@cue/store";
import { LeaseUnavailableError } from "./leases.js";
import type { HookPoint, PreRunOutput } from "../hooks.js";
import { tailLines, type LineTail } from "../process.js";
import { ensureDir, errorMessage, jobPaths, writeJson, type Runtime } from "../runtime.js";

/**
 * Per-attempt state kept in the store's `runtime` column, so a restarted
 * JobActor (after a crash or a daemon restart) continues where it stopped.
 */
const AttemptSchema = z.object({
  workdir: z.string().nullable(),
  prompt: z.string().nullable(),
  env: z.record(z.string(), z.string()),
  resumeSession: z.string().nullable(),
  handle: z.object({ pgid: z.number(), unit: z.string().nullable() }).nullable(),
  offset: z.number(),
  runStartedAt: z.number().nullable(),
  killedFor: z.enum(["cancel", "timeout"]).nullable(),
  killSentAt: z.number().nullable(),
  escalated: z.boolean(),
  cancelSeen: z.boolean(),
  exitCode: z.number().nullable(),
  sessionId: z.string().nullable(),
  /** Last assistant message, the report for harnesses whose result carries no text. */
  lastMessage: z.string().nullable().default(null),
  result: z
    .object({ ok: z.boolean(), text: z.string().nullable(), costUsd: z.number().nullable(), numTurns: z.number().nullable(), permissionDenials: z.number() })
    .nullable(),
  denials: z.number(),
  /** Tools named by denial events, in order, without repeats. */
  deniedTools: z.array(z.string()).default([]),
  rateLimit: z.object({ resetsAt: z.string().nullable(), detail: z.string() }).nullable(),
  unparsed: z.number(),
  flags: z.array(z.string()),
  /** Outcome decided before the harness ran (preRun failure, cancel before start). */
  verdict: z.enum(TERMINAL_STATUSES).nullable(),
  error: z.string().nullable(),
});
type Attempt = z.infer<typeof AttemptSchema>;

const freshAttempt = (): Attempt => ({
  workdir: null,
  prompt: null,
  env: {},
  resumeSession: null,
  handle: null,
  offset: 0,
  runStartedAt: null,
  killedFor: null,
  killSentAt: null,
  escalated: false,
  cancelSeen: false,
  exitCode: null,
  sessionId: null,
  lastMessage: null,
  result: null,
  denials: 0,
  deniedTools: [],
  rateLimit: null,
  unparsed: 0,
  flags: [],
  verdict: null,
  error: null,
});

interface Prepared {
  readonly workdir: string;
  readonly env: Record<string, string>;
  readonly promptAppend: string[];
  readonly resumeSession: string | null;
  readonly flags: string[];
  readonly fatal: string | null;
}

const MESSAGE_EVENT_CHARS = 4000;

export function maxRunMs(spec: JobSpec, limits: Runtime["config"]["limits"]): number {
  return Math.min(spec.maxMinutes ?? limits.defaultMaxMinutes, limits.maxMaxMinutes) * 60_000;
}

/**
 * One attempt of one job: prepare (preRun hooks) → run (harness process) →
 * post (postRun hooks) → finalize (result.json, onComplete hooks, finish).
 * Each phase is written to the store before its side effects. Slow work runs
 * off the mailbox and reports back with a cast, so ticks keep renewing the
 * lease and noticing cancel requests.
 */
export const JobActor = createActor((ctx, self, rt: Runtime, initial: Lease, pool: PoolConfig, scheduler: ActorRef, requestedAt: number) => {
  let lease = initial;
  const id = initial.jobId;
  const key = poolKey(pool);
  const paths = jobPaths(rt.config.dataDir, id);
  const adapter = rt.adapters.get(pool.harness);
  const ttlMs = rt.config.limits.leaseTtlSec * 1000;
  // When the request that last granted or renewed the lease was sent, by this node's clock:
  // the hub stamps `expiresAt` with its own clock, so the two are never compared. The hub
  // handled the request after it was sent, so its expiry is at least a TTL after this.
  let renewedAt = requestedAt;
  // A runner that can't renew stops its harness this long before the hub could expire the
  // lease: a renewal call blocks for up to the lease timeout, and a tick or two may be queued.
  const fenceMs = rt.hub === rt.owner ? ttlMs : ttlMs - fenceMargin(rt.config);
  const overdue = () => rt.now() - renewedAt >= fenceMs;
  function selfFence(): void {
    if (st.handle) rt.processes.kill(st.handle, "SIGKILL");
    event("lease-lost", { owner: lease.owner, fence: lease.fence, reason: "not renewed within the lease TTL" });
    stop("lease-lost");
  }
  const parsedRuntime = AttemptSchema.safeParse(rt.store.getRuntime(id));
  let st: Attempt = parsedRuntime.success ? parsedRuntime.data : freshAttempt();
  let tail: LineTail | null = null;
  let busy = false;
  let stopped = false;
  /** A step whose lease call couldn't reach the hub; run again by a later tick. */
  let retry: (() => void | Promise<void>) | null = null;
  /** Set while lease calls fail as unreachable, so one outage records one event. */
  let unreachableSince: number | null = null;

  const persist = () => rt.store.setRuntime({ lease, runtime: st });
  const event = (type: string, data: unknown = null) => rt.store.appendEvent({ jobId: id, type, data });
  const send = (method: string, ...args: unknown[]) => ctx.self.cast({ method, args });
  const spec = (): JobSpec => {
    const rec = rt.store.getJob(id);
    if (!rec) throw new Error(`job ${id} vanished from the store`);
    return rec.spec;
  };

  function stop(reason: string): void {
    if (stopped) return;
    stopped = true;
    // The attempt is over, so its harness must be too (it normally exited or was just
    // killed). Then forget its pgid, so neither a later attempt nor a restart's orphan sweep
    // signals it once the pid is reused.
    if (st.handle) {
      if (rt.processes.status(st.handle, paths.exitCode).kind === "running") rt.processes.kill(st.handle, "SIGKILL");
      rt.store.forgetHandle(id);
    }
    scheduler.cast({ method: "jobDone", args: [id, reason] });
    ctx.exit();
  }

  /** Runs a step; a lost lease stops the attempt, anything else fails the job through the normal phases. */
  async function guard(step: () => void | Promise<void>): Promise<void> {
    if (stopped) return;
    try {
      await step();
    } catch (err) {
      if (err instanceof LeaseUnavailableError) {
        // The hub didn't answer. The harness keeps running and a later tick retries the step
        // (each step's first lease call comes before its side effects). Past a full TTL without
        // a renewal the hub has reclaimed the job, so stop working on it here.
        if (step !== tick && retry === null) retry = step;
        if (unreachableSince === null) {
          unreachableSince = rt.now();
          event("lease-unavailable", { message: err.message });
        }
        if (overdue()) selfFence();
        return;
      }
      if (err instanceof StaleLeaseError) {
        // Someone else owns the job now; make sure our harness doesn't keep working on it.
        if (st.handle) rt.processes.kill(st.handle, "SIGKILL");
        event("lease-lost", { owner: lease.owner, fence: lease.fence });
        stop("lease-lost");
        return;
      }
      event("error", { message: errorMessage(err) });
      if (busy) return;
      try {
        if (st.verdict === null) {
          st = { ...st, verdict: "failed", error: errorMessage(err) };
          await finalize();
        } else {
          stop("error");
        }
      } catch (inner) {
        event("error", { message: errorMessage(inner) });
        stop("error");
      }
    }
  }

  async function runHooks(point: HookPoint, hooks: readonly HookConfig[], workdir: string, resultPath?: string): Promise<{ outputs: PreRunOutput[]; failures: string[]; fatal: string | null }> {
    const outputs: PreRunOutput[] = [];
    const failures: string[] = [];
    let dir = workdir;
    for (const hook of hooks) {
      const outcome = await rt.hooks.run({
        hook,
        context: { point, jobId: id, jobDir: paths.dir, workdir: dir, ...(resultPath === undefined ? {} : { resultPath }) },
      });
      if (outcome.kind === "ok") {
        outputs.push(outcome.output);
        if (outcome.output.workdir !== undefined) dir = outcome.output.workdir;
        continue;
      }
      const what = outcome.kind === "timeout" ? "timed out" : `exited ${outcome.exitCode ?? "?"}: ${outcome.stderrTail.trim()}`;
      const msg = `${point} hook ${hook.run[0] ?? "?"} ${what}`;
      failures.push(msg);
      if (point === "preRun" && hook.required) return { outputs, failures, fatal: msg };
    }
    return { outputs, failures, fatal: null };
  }

  // --- prepare ---------------------------------------------------------------

  async function prepare(): Promise<void> {
    const s = spec();
    const rec = rt.store.getJob(id);
    await rt.leases.setPhase({ lease, phase: "prepare" });
    // A harness from an earlier attempt on this node that is still running lost its lease
    // (this node holds the job again under a newer fence): stop it before starting another.
    if (st.handle && rt.processes.status(st.handle, paths.exitCode).kind === "running") {
      rt.processes.kill(st.handle, "SIGKILL");
      event("orphan-killed", { pgid: st.handle.pgid, unit: st.handle.unit, node: rt.owner });
    }
    st = freshAttempt();
    ensureDir(paths.dir);
    writeJson(paths.jobJson, { id, attempt: rec?.attempt ?? null, pool: key, spec: s });
    const workdir = s.workdir ?? paths.dir;
    persist();
    busy = true;
    runHooks("preRun", rt.config.hooks.preRun, workdir)
      .then((r): Prepared => {
        const env: Record<string, string> = {};
        let dir = workdir;
        let resumeSession: string | null = null;
        const promptAppend: string[] = [];
        for (const o of r.outputs) {
          Object.assign(env, o.env ?? {});
          if (o.workdir !== undefined) dir = o.workdir;
          if (o.resumeSession !== undefined) resumeSession = o.resumeSession;
          if (o.promptAppend !== undefined && o.promptAppend !== "") promptAppend.push(o.promptAppend);
        }
        return { workdir: dir, env, promptAppend, resumeSession, flags: r.failures.length > 0 ? ["preRun-hook-failed"] : [], fatal: r.fatal };
      })
      .catch((err: unknown): Prepared => ({ workdir, env: {}, promptAppend: [], resumeSession: null, flags: [], fatal: `preRun: ${errorMessage(err)}` }))
      .then((p) => send("prepared", p));
  }

  async function onPrepared(p: Prepared): Promise<void> {
    busy = false;
    st = {
      ...st,
      workdir: p.workdir,
      env: p.env,
      resumeSession: p.resumeSession,
      prompt: [spec().prompt, ...p.promptAppend].join("\n\n"),
      flags: [...st.flags, ...p.flags],
    };
    if (p.fatal !== null) {
      st = { ...st, verdict: "failed", error: p.fatal };
      event("hook-failed", { point: "preRun", error: p.fatal });
    } else if (st.cancelSeen || rt.store.getJob(id)?.cancelRequested) {
      st = { ...st, verdict: "cancelled", error: "cancelled before the harness started" };
    }
    persist();
    if (st.verdict !== null) await post();
    else await startRun();
  }

  // --- run -------------------------------------------------------------------

  async function startRun(): Promise<void> {
    if (!adapter) throw new Error(`no adapter registered for harness ${pool.harness}`);
    const s = spec();
    const workdir = st.workdir ?? paths.dir;
    const inv = adapter.build({ jobId: id, spec: s, prompt: st.prompt ?? s.prompt, workdir, pool, resumeSession: st.resumeSession });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(rt.baseEnv)) if (v !== undefined) env[k] = v;
    Object.assign(env, pool.env, st.env, inv.env, { CUE_JOB_ID: id });

    await rt.leases.setPhase({ lease, phase: "run" });
    rmSync(paths.exitCode, { force: true });
    const handle = rt.processes.start({
      jobId: id,
      argv: inv.argv,
      cwd: workdir,
      env,
      stdoutPath: paths.stdout,
      stderrPath: paths.stderr,
      exitCodePath: paths.exitCode,
      maxMinutes: maxRunMs(s, rt.config.limits) / 60_000,
    });
    st = { ...st, handle, offset: 0, runStartedAt: rt.now() };
    persist();
    event("started", { pool: key, pgid: handle.pgid, unit: handle.unit });
    tail = tailLines(paths.stdout, 0);
  }

  async function resumeRun(): Promise<void> {
    if (st.handle === null) {
      // Crashed between recording the phase and starting the process.
      await startRun();
      return;
    }
    tail = tailLines(paths.stdout, st.offset);
    event("reattached", { pgid: st.handle.pgid, offset: st.offset });
  }

  function consume(lines: readonly string[]): void {
    if (!adapter) return;
    for (const line of lines) {
      for (const ev of adapter.parseLine(line)) record(ev);
    }
  }

  function record(ev: HarnessEvent): void {
    switch (ev.kind) {
      case "session":
        st = { ...st, sessionId: ev.sessionId };
        event("session", ev);
        return;
      case "message":
        st = { ...st, lastMessage: ev.text };
        event("message", { text: ev.text.slice(0, MESSAGE_EVENT_CHARS) });
        return;
      case "tool":
        event("tool", ev);
        return;
      case "denial":
        st = { ...st, denials: st.denials + 1, deniedTools: st.deniedTools.includes(ev.tool) ? st.deniedTools : [...st.deniedTools, ev.tool] };
        event("denial", ev);
        return;
      case "flag":
        if (!st.flags.includes(ev.flag)) st = { ...st, flags: [...st.flags, ev.flag] };
        event("flag", ev);
        return;
      case "rate_limit":
        // A later signal without a reset time (e.g. the result text) must not erase a known one.
        st = { ...st, rateLimit: { resetsAt: ev.resetsAt ?? st.rateLimit?.resetsAt ?? null, detail: ev.detail } };
        event("rate-limit", ev);
        return;
      case "result":
        st = {
          ...st,
          result: { ok: ev.ok, text: ev.text, costUsd: ev.costUsd, numTurns: ev.numTurns, permissionDenials: ev.permissionDenials },
        };
        event("result", { ok: ev.ok, costUsd: ev.costUsd, numTurns: ev.numTurns, permissionDenials: ev.permissionDenials });
        return;
      case "unparsed":
        st = { ...st, unparsed: st.unparsed + 1 };
        return;
    }
  }

  function kill(reason: "cancel" | "timeout"): void {
    if (st.handle === null) return;
    rt.processes.kill(st.handle, "SIGTERM");
    st = { ...st, killedFor: reason, killSentAt: rt.now() };
    persist();
    event("killing", { reason });
  }

  async function poll(): Promise<void> {
    const handle = st.handle;
    if (tail === null || handle === null) return;
    const before = tail.offset;
    consume(tail.read());
    const now = rt.now();

    if (st.killedFor === null) {
      if (rt.store.getJob(id)?.cancelRequested) kill("cancel");
      else if (st.runStartedAt !== null && now - st.runStartedAt > maxRunMs(spec(), rt.config.limits)) kill("timeout");
    } else if (!st.escalated && st.killSentAt !== null && now - st.killSentAt > rt.killGraceMs) {
      rt.processes.kill(handle, "SIGKILL");
      st = { ...st, escalated: true };
    }

    const status = rt.processes.status(handle, paths.exitCode);
    if (status.kind === "running") {
      if (tail.offset !== before) {
        st = { ...st, offset: tail.offset };
        persist();
      }
      return;
    }
    consume(tail.flush());
    st = { ...st, offset: tail.offset, exitCode: status.kind === "exited" ? status.exitCode : null };
    if (status.kind === "gone" && st.killedFor === null) st = { ...st, error: "harness process disappeared without an exit code" };
    tail = null;
    persist();
    // A step of its own, so it can be retried if the hub doesn't answer.
    send("exited");
  }

  // --- post ------------------------------------------------------------------

  function decide(): { status: TerminalStatus; error: string | null } {
    if (st.verdict !== null) return { status: st.verdict, error: st.error };
    if (st.killedFor === "cancel") return { status: "cancelled", error: "cancelled while running" };
    if (st.killedFor === "timeout") return { status: "timeout", error: `exceeded ${maxRunMs(spec(), rt.config.limits) / 60_000} minutes` };
    const denials = Math.max(st.denials, st.result?.permissionDenials ?? 0);
    if (denials > 0 && (pool.onDenial ?? rt.config.safety.onDenial) === "block") {
      const tools = st.deniedTools.length > 0 ? ` (${st.deniedTools.join(", ")})` : "";
      return { status: "blocked", error: `blocked by ${denials} permission denial${denials === 1 ? "" : "s"}${tools}` };
    }
    if (st.exitCode === 0 && st.result?.ok === true) return { status: "succeeded", error: null };
    if (st.result !== null && !st.result.ok) return { status: "failed", error: st.result.text || "harness reported an error" };
    if (st.error !== null) return { status: "failed", error: st.error };
    if (st.exitCode !== 0) return { status: "failed", error: `harness exited with code ${st.exitCode ?? "unknown"}` };
    return { status: "failed", error: "harness exited without a result" };
  }

  function buildResult(decision: { status: TerminalStatus; error: string | null }, extraFlags: readonly string[] = []): JobResult {
    const denials = Math.max(st.denials, st.result?.permissionDenials ?? 0);
    const flags = new Set([...st.flags, ...extraFlags]);
    if (denials > 0) flags.add("permission-denied");
    if (st.unparsed > 0) flags.add("unparsed-output");
    return {
      id,
      status: decision.status,
      pool: key,
      exitCode: st.exitCode,
      error: decision.error,
      report: st.result?.text ?? st.lastMessage,
      costUsd: st.result?.costUsd ?? null,
      numTurns: st.result?.numTurns ?? null,
      sessionId: st.sessionId,
      permissionDenials: denials,
      flags: [...flags],
      startedAt: rt.store.getJob(id)?.startedAt ?? null,
      finishedAt: new Date(rt.now()).toISOString(),
    };
  }

  async function post(): Promise<void> {
    const killedOrDecided = st.verdict !== null || st.killedFor !== null;
    if (!killedOrDecided && st.rateLimit !== null && st.result?.ok !== true) {
      // Not the job's fault: the scheduler pauses the account and then puts the job back without
      // spending an attempt, in one message, so no scheduling pass can lease it in between.
      scheduler.cast({ method: "rateLimited", args: [key, st.rateLimit.resetsAt, lease] });
      stop("rate-limited");
      return;
    }
    await rt.leases.setPhase({ lease, phase: "post" });
    writeJson(paths.resultJson, buildResult(decide()));
    busy = true;
    runHooks("postRun", rt.config.hooks.postRun, st.workdir ?? paths.dir, paths.resultJson)
      .then((r) => r.failures)
      .catch((err: unknown) => [`postRun: ${errorMessage(err)}`])
      .then((failures) => send("posted", failures));
  }

  async function onPosted(failures: readonly string[]): Promise<void> {
    busy = false;
    if (failures.length > 0) {
      st = { ...st, flags: [...st.flags, "postRun-hook-failed"] };
      event("hook-failed", { point: "postRun", errors: failures });
    }
    persist();
    await finalize();
  }

  // --- finalize --------------------------------------------------------------

  async function finalize(): Promise<void> {
    await rt.leases.setPhase({ lease, phase: "finalize" });
    ensureDir(paths.dir);
    writeJson(paths.resultJson, buildResult(decide()));
    persist();
    busy = true;
    runHooks("onComplete", rt.config.hooks.onComplete, st.workdir ?? paths.dir, paths.resultJson)
      .then((r) => r.failures)
      .catch((err: unknown) => [`onComplete: ${errorMessage(err)}`])
      .then((failures) => send("completed", failures));
  }

  async function onCompleted(failures: readonly string[]): Promise<void> {
    busy = false;
    if (failures.length > 0) event("hook-failed", { point: "onComplete", errors: failures });
    const result = buildResult(decide(), failures.length > 0 ? ["onComplete-hook-failed"] : []);
    writeJson(paths.resultJson, result);
    await rt.leases.finish({ lease, result });
    event("finished", { status: result.status, flags: result.flags });
    void rt.notify({ result, jobDir: paths.dir, resultPath: paths.resultJson });
    stop("finished");
  }

  // --- driver ----------------------------------------------------------------

  async function begin(): Promise<void> {
    const rec = rt.store.getJob(id);
    if (!rec || rec.phase === "done") {
      stop("gone");
      return;
    }
    if (rec.phase === null && rec.attempt > rt.config.limits.maxAttempts) {
      st = { ...freshAttempt(), verdict: "failed", error: `gave up after ${rt.config.limits.maxAttempts} attempts` };
      await finalize();
      return;
    }
    switch (rec.phase) {
      case null:
      case "prepare":
        await prepare();
        return;
      case "run":
        await resumeRun();
        return;
      case "post":
        // Re-run post hooks: they must be idempotent.
        await post();
        return;
      case "finalize":
        await finalize();
        return;
    }
  }

  async function tick(): Promise<void> {
    // A renewal that can't reach the hub doesn't stop this tick from tailing output and
    // enforcing cancel and timeout; it is reported (through guard) at the end.
    let unreachable: LeaseUnavailableError | null = null;
    // On a runner, a tick that comes too late (the process was stopped, or the event loop
    // stalled) may already be past the point where the hub can reclaim the job.
    if (rt.hub !== rt.owner && overdue()) {
      selfFence();
      return;
    }
    if (rt.now() - renewedAt >= ttlMs / 2 || unreachableSince !== null) {
      try {
        const sentAt = rt.now();
        lease = await rt.leases.renewLease({ lease, ttlMs, now: sentAt });
        renewedAt = sentAt;
        unreachableSince = null;
      } catch (err) {
        if (!(err instanceof LeaseUnavailableError)) throw err;
        unreachable = err;
      }
    }
    if (busy) {
      if (!st.cancelSeen && rt.store.getJob(id)?.cancelRequested) st = { ...st, cancelSeen: true };
    } else if (retry !== null && unreachable === null) {
      const step = retry;
      retry = null;
      try {
        await step();
      } catch (err) {
        if (err instanceof LeaseUnavailableError) retry = step;
        throw err;
      }
    } else {
      await poll();
    }
    if (unreachable !== null) throw unreachable;
  }

  self.sendInterval({ method: "tick", args: [] }, rt.config.limits.tickMs);
  send("begin");

  return self
    .onCast("begin", () => guard(begin))
    .onCast("tick", () => guard(tick))
    .onCast("prepared", (p: Prepared) => guard(() => onPrepared(p)))
    .onCast("exited", () => guard(post))
    .onCast("posted", (failures: string[]) => guard(() => onPosted(failures)))
    .onCast("completed", (failures: string[]) => guard(() => onCompleted(failures)))
    .onCall("state", () => ({ id, busy, stopped, phase: rt.store.getJob(id)?.phase ?? null }));
});
