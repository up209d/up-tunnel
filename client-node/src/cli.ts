#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { Agent, AuthError, CLIENT_ID } from "./agent.js";
import {
  ConfigError,
  defaultName,
  findDefaultConfig,
  loadConfigFile,
  parseRequiredCookie,
  parseRequiredHeader,
  parseTarget,
  pingFromEnv,
  specsFromConfig,
  stallTimeoutFromEnv,
  type AgentConfig,
  type TunnelSpec,
} from "./config.js";
import { configureFromEnv as configureHealthLog } from "./healthlog.js";
import { log, setLevel } from "./log.js";

const VERSION = "0.1.0";

const USAGE = `uptunnel ${VERSION} — expose a local HTTP or TCP service through your own tunnel server

Usage
  uptunnel http <port|host:port> --subdomain <name> [--rewrite-host]
                [--require-header <h>] [--require-cookie <c>]
  uptunnel tcp  <port|host:port> [--subdomain <name>] [--remote-port <n>]
  uptunnel [--config up.yaml]        run every tunnel declared in the config file

Options
  -c, --config <path>   config file; up.yaml / up.yml / up.json is found automatically
      --server <url>    control URL, e.g. wss://tunnel.example.com/control
      --token <secret>  this device's shared secret
      --name <label>    label shown in server logs (default: hostname)
      --subdomain <s>   becomes <s>.tun.<your-domain>; required for http, optional for
                        tcp (reached at <s>.tun.<your-domain>:<port>)
      --remote-port <n> preferred public port for tcp; the server picks one if omitted
      --rewrite-host    rewrite Host to the local target (Vite, webpack, Angular)
      --require-header <h>  http only: answer 401 unless the request carries this header,
                        e.g. "x-tunnel-key: my-secret"
      --require-cookie <c>  the same with a cookie, for browsers, e.g. "tunnel_key=my-secret";
                        with both options, either one is enough
      --insecure        skip TLS verification (self-signed certificates only)
  -v, --verbose         debug logging
      --version         print the version
  -h, --help            print this help

Environment
  UPTUNNEL_SERVER, UPTUNNEL_TOKEN, UPTUNNEL_NAME
  UPTUNNEL_PING_INTERVAL   keepalive period in seconds (default 20; 0 disables)
  UPTUNNEL_PING_TIMEOUT    seconds to wait for a pong before reconnecting (default 20; 0 waits)
  UPTUNNEL_STALL_TIMEOUT   seconds without working tunnels before the process exits so
                           pm2/systemd restart it (default 600 under pm2 or systemd,
                           off otherwise; 0 disables)
  UPTUNNEL_HEALTH_LOG      health log path (default ./health.log; empty disables)
  UPTUNNEL_HEALTH_LOG_MAX_LINES  line ceiling for that file (default 1000)
`;

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c" },
        server: { type: "string" },
        token: { type: "string" },
        name: { type: "string" },
        subdomain: { type: "string" },
        "remote-port": { type: "string" },
        "rewrite-host": { type: "boolean", default: false },
        "require-header": { type: "string" },
        "require-cookie": { type: "string" },
        insecure: { type: "boolean", default: false },
        verbose: { type: "boolean", short: "v", default: false },
        version: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }

  const { values: opts, positionals } = parsed;

  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (opts.verbose) setLevel("debug");
  // On by default; UPTUNNEL_HEALTH_LOG picks the path, empty turns it off.
  configureHealthLog();

  let cfg: AgentConfig;
  try {
    cfg = await resolveConfig(opts, positionals);
  } catch (err) {
    if (err instanceof ConfigError) {
      log.error(err.message);
      return 2;
    }
    throw err;
  }

  const agent = new Agent(cfg);
  const shutdown = () => {
    agent.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await agent.runForever();
  } catch (err) {
    if (err instanceof AuthError) {
      log.error(`authentication failed — ${err.message}`);
      return 1;
    }
    throw err;
  }
  return 0;
}

type Options = {
  config?: string | undefined;
  server?: string | undefined;
  token?: string | undefined;
  name?: string | undefined;
  subdomain?: string | undefined;
  "remote-port"?: string | undefined;
  "rewrite-host": boolean;
  "require-header"?: string | undefined;
  "require-cookie"?: string | undefined;
  insecure: boolean;
};

async function resolveConfig(opts: Options, positionals: string[]): Promise<AgentConfig> {
  const command = positionals[0];
  if (command !== undefined && command !== "http" && command !== "tcp") {
    throw new ConfigError(`unknown command ${JSON.stringify(command)} — expected http or tcp`);
  }

  for (const flag of ["require-header", "require-cookie"] as const) {
    if (opts[flag] !== undefined && command !== "http") {
      throw new ConfigError(
        `--${flag} only works with \`uptunnel http\`; in a config file, ` +
          `set ${flag.replace("-", "_")} on the tunnel`,
      );
    }
  }

  let raw: Record<string, unknown> = {};
  const path = opts.config ?? findDefaultConfig();
  if (path) {
    raw = await loadConfigFile(path);
    log.debug(`loaded config from ${path}`);
  }

  const server = opts.server ?? process.env.UPTUNNEL_SERVER ?? asString(raw.server);
  const token = opts.token ?? process.env.UPTUNNEL_TOKEN ?? asString(raw.token);
  const name = opts.name ?? asString(raw.name) ?? defaultName();

  if (!server) {
    throw new ConfigError(
      "no server URL — pass --server, set UPTUNNEL_SERVER, or put it in the config",
    );
  }
  if (!token) {
    throw new ConfigError(
      "no token — pass --token, set UPTUNNEL_TOKEN, or put it in the config",
    );
  }

  let tunnels: TunnelSpec[];
  if (command === "http") {
    if (!opts.subdomain) throw new ConfigError("http tunnels need --subdomain");
    const [targetHost, targetPort] = parseTarget(requireTarget(positionals));
    tunnels = [
      {
        name: opts.subdomain,
        kind: "http",
        targetHost,
        targetPort,
        subdomain: opts.subdomain,
        rewriteHost: opts["rewrite-host"],
      },
    ];
    if (opts["require-header"] !== undefined) {
      tunnels[0]!.requireHeader = parseRequiredHeader(opts["require-header"]);
    }
    if (opts["require-cookie"] !== undefined) {
      tunnels[0]!.requireCookie = parseRequiredCookie(opts["require-cookie"]);
    }
  } else if (command === "tcp") {
    const [targetHost, targetPort] = parseTarget(requireTarget(positionals));
    const spec: TunnelSpec = { name: `tcp-${targetPort}`, kind: "tcp", targetHost, targetPort };
    if (opts.subdomain) spec.subdomain = opts.subdomain;
    if (opts["remote-port"]) {
      const [, port] = parseTarget(opts["remote-port"]);
      spec.remotePort = port;
    }
    tunnels = [spec];
  } else {
    tunnels = specsFromConfig(raw);
    if (tunnels.length === 0) {
      throw new ConfigError(
        "nothing to expose — declare tunnels in the config, or run " +
          "`uptunnel http <port> --subdomain <name>`",
      );
    }
  }

  return {
    server,
    token,
    name,
    tunnels,
    insecure: opts.insecure || raw.insecure === true,
    ...pingFromEnv(),
    stallTimeoutMs: stallTimeoutFromEnv(),
    // A fresh process is the only reset that also clears state we don't know about.
    onStall: () => process.exit(1),
  };
}

function requireTarget(positionals: string[]): string {
  const target = positionals[1];
  if (!target) throw new ConfigError("missing target — e.g. `uptunnel http 3000 --subdomain web`");
  return target;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// Only run when invoked as a program, so importing this file stays side-effect free.
// realpath on both sides so the npm bin symlink resolves to the same file.
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      log.error(String(err instanceof Error ? err.stack ?? err.message : err));
      process.exit(1);
    },
  );
}

export { CLIENT_ID, VERSION };
