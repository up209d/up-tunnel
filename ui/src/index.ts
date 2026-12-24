import { loadConfig } from "./config.js";
import { createUiServer } from "./server.js";

function main(): void {
  const cfg = loadConfig();
  const server = createUiServer(cfg);
  server.on("error", (err: NodeJS.ErrnoException) => {
    console.error(
      err.code === "EADDRINUSE"
        ? `Port ${cfg.port} is already in use. Set UI_PORT to another one.`
        : `Cannot listen on ${cfg.host}:${cfg.port}: ${err.message}`,
    );
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log(`uptunnel UI ready at ${cfg.origins.join(" and ")} (listening on ${cfg.host}:${cfg.port}, server ${cfg.adminUrl})`);
    for (const origin of cfg.origins) {
      if (origin.startsWith("http:") && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(origin)) {
        console.warn(`Warning: ${origin} is not encrypted, so others on the network could read the password.`);
      }
    }
  });
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

try {
  main();
} catch (err) {
  console.error(`The UI cannot start: ${(err as Error).message}`);
  process.exit(1);
}
