// Runs the server and the UI together for local development, on any OS.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const server = join(import.meta.dirname, "..");
const ui = join(server, "..", "ui");

for (const dir of [server, ui]) {
  for (const need of [".env", "node_modules"]) {
    if (!existsSync(join(dir, need))) {
      console.error(`${join(dir, need)} is missing. ${need === ".env" ? "Copy .env.example to .env and fill it in" : "Run npm install"} in ${dir}.`);
      process.exit(1);
    }
  }
}

// node directly rather than npm: on Windows npm is a script that spawn cannot start.
const children = [server, ui].map((cwd) =>
  spawn(process.execPath, ["--env-file=.env", "--import", "tsx", "--watch", "src/index.ts"], { cwd, stdio: "inherit" }),
);
const stop = () => children.forEach((c) => c.kill());
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const c of children) {
  c.on("exit", (code) => {
    stop();
    process.exitCode ||= code ?? 0;
  });
}
