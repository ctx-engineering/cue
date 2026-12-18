#!/usr/bin/env node
import { loggerConfig } from "libeam";
import { loadConfig, messagingClient, VERSION } from "@cue/core";
import { claudeAdapter, codexAdapter } from "@cue/harness";
import { describeConfig, startCued } from "./daemon.js";
import { agentSocketPath } from "./messaging/socket.js";

if (process.argv[2] === "--version" || process.argv[2] === "-v") {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
if (process.argv[2] === "--check") {
  // Validate a config without starting anything: before restarting with an edited cue.yaml.
  try {
    for (const line of describeConfig(loadConfig(process.argv[3] ?? "cue.yaml"), [claudeAdapter, codexAdapter])) process.stdout.write(`${line}\n`);
    process.stdout.write("ok\n");
    process.exit(0);
  } catch (err) {
    process.stderr.write(`cued: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
const configPath = process.argv[2] ?? "cue.yaml";
const level = process.env["CUE_LOG_LEVEL"];
loggerConfig.level = level === "debug" || level === "info" || level === "error" || level === "none" ? level : "warn";

async function main(): Promise<void> {
  const config = loadConfig(configPath);
  const socket = config.messaging.enabled && messagingClient(config) !== null ? agentSocketPath(config) : undefined;
  const cued = await startCued({ config, adapters: [claudeAdapter, codexAdapter], ...(socket === undefined ? {} : { agentSocket: socket }) });
  const { port, bindAddress } = config.node;
  process.stderr.write(`cued: node ${cued.nodeId} up; clients use CUE_SEEDS=${config.node.advertiseAddress ?? bindAddress}:${port + 2}\n`);
  if (socket !== undefined) process.stderr.write(`cued: agent messaging on ${socket}\n`);
  else if (config.messaging.enabled) process.stderr.write("cued: agent messaging is off: clients are configured but messaging.client names none\n");
  if (Object.keys(config.clients).length === 0) {
    process.stderr.write("cued: warning: no clients configured, so anyone with CUE_COOKIE can call every verb (see `clients` in cue.yaml)\n");
  }

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`cued: ${signal}, shutting down (running harnesses keep going and are re-attached on restart)\n`);
    cued.shutdown().then(
      () => process.exit(0),
      (err: unknown) => {
        process.stderr.write(`cued: shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(1);
      },
    );
  };
  void cued.fatal.then((err) => {
    process.stderr.write(`cued: stopped: ${err.message}\n`);
    process.exit(1);
  });
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

main().catch((error: unknown) => {
  process.stderr.write(`cued: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
