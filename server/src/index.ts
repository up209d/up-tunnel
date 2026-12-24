import { AdminServer } from "./admin.js";
import { Alerter } from "./alerts.js";
import { loadConfig } from "./config.js";
import { ControlPlane } from "./control.js";
import { configure as configureHealthLog, health } from "./healthlog.js";
import { HttpFrontend } from "./http-frontend.js";
import { logger } from "./log.js";
import { Registry } from "./registry.js";
import { State } from "./state.js";
import { SystemMonitor } from "./system.js";
import { TcpFrontend } from "./tcp-frontend.js";
import { TokenStore } from "./tokens.js";

const log = logger("main");

async function main(): Promise<void> {
  const tokens = TokenStore.fromEnv();
  const cfg = loadConfig(tokens.entries);
  // Before anything can connect, so the first agent's handshake is recorded.
  configureHealthLog(cfg.healthLogFile, cfg.healthLogMaxLines);
  const state = await State.open(cfg.stateDir, cfg.stateMaxBytes);

  const tcp = new TcpFrontend(cfg, state.policy);
  const registry = new Registry(cfg, (tunnel) => tcp.bind(tunnel), state);
  const control = new ControlPlane(cfg, registry, state);
  const http = new HttpFrontend(cfg, registry);
  const alerter = new Alerter(state, cfg.tokens);
  const system = new SystemMonitor(state.store.dir ?? process.cwd());
  const admin = new AdminServer(cfg, control, registry, state, tokens, alerter, system);

  await control.listen();
  await http.listen();
  await admin.listen();
  state.start(() => registry.tunnels);
  state.stats.event({ type: "server_started" });
  alerter.start();
  system.start();

  log.info("uptunnel server ready", {
    tokens: cfg.tokens.length,
    httpDomain: cfg.httpDomain,
    streamWindowKb: Math.round(cfg.streamWindow / 1024),
  });
  // A restart marker: without it, a gap in the health log is ambiguous between
  // "the relay was down" and "no agent had anything to say".
  health("server started", {
    httpDomain: cfg.httpDomain,
    heartbeatMs: cfg.heartbeatMs,
    heartbeatMisses: cfg.heartbeatMisses,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("shutting down", { signal });
    // Saved before the listeners close: that waits for open connections, and a process
    // manager may not wait that long.
    alerter.stop();
    control.dismissAll();
    state.stats.event({ type: "server_stopped" });
    await state.close();
    await Promise.all([control.close(), http.close(), admin.close()]);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  // Windows has no SIGTERM; PM2 can send this message there instead.
  process.on("message", (m) => {
    if (m === "shutdown") void shutdown("shutdown message");
  });
}

main().catch((err) => {
  log.error("fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
