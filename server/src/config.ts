import type { TokenEntry } from "./tokens.js";

export interface Config {
  controlPort: number;
  controlHost: string;
  controlPath: string;

  httpPort: number;
  httpHost: string;
  /** Base domain for HTTP tunnels; `foo.<httpDomain>` routes to the `foo` tunnel. */
  httpDomain: string;
  publicScheme: "http" | "https";
  /** Hostname advertised for TCP tunnels that did not ask for a subdomain. */
  publicTcpHost: string;

  tcpBindHost: string;
  tcpPortMin: number;
  tcpPortMax: number;

  adminPort: number;
  adminHost: string;
  adminToken: string | null;

  /** Initial per-stream, per-direction credit in bytes. */
  streamWindow: number;
  /** Pause every stream on an agent once its socket has this many bytes queued. */
  wsMaxBuffered: number;
  heartbeatMs: number;
  /**
   * Consecutive unanswered pings tolerated before an agent is terminated.
   * 1 was too strict: a single dropped pong on an otherwise healthy device
   * freed its subdomain and turned every request into a 502. The default is
   * deliberately generous — the agents run their own ping in the other
   * direction and reconnect on their own within ~2 intervals, so the server
   * giving up early only costs the subdomain; it never speeds up recovery.
   */
  heartbeatMisses: number;
  /** Cap on bytes buffered while peeking for the HTTP Host header. */
  maxHttpHeadBytes: number;

  /**
   * Bounded file recording heartbeat/session events. Null disables it.
   * A relative path resolves against the process working directory.
   */
  healthLogFile: string | null;
  healthLogMaxLines: number;

  /** Folder for the state database: devices, traffic, visitors, blocks, settings. */
  stateDir: string;
  stateMaxBytes: number;
  /** Labels no agent may claim, on top of the built-in ones. */
  reservedSubdomains: string[];

  tokens: TokenEntry[];
}

function envInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${key} must be an integer, got ${JSON.stringify(raw)}`);
  return n;
}

function envStr(key: string, fallback: string): string {
  const raw = process.env[key];
  return raw === undefined || raw === "" ? fallback : raw;
}

export function loadConfig(tokens: TokenEntry[]): Config {
  const httpDomain = envStr("HTTP_DOMAIN", "tun.localhost").toLowerCase().replace(/^\.+/, "");
  const tcpPortMin = envInt("TCP_PORT_MIN", 20000);
  const tcpPortMax = envInt("TCP_PORT_MAX", 20099);
  if (tcpPortMax < tcpPortMin) throw new Error("TCP_PORT_MAX must be >= TCP_PORT_MIN");

  const scheme = envStr("PUBLIC_SCHEME", "https");
  if (scheme !== "http" && scheme !== "https") throw new Error("PUBLIC_SCHEME must be http or https");

  const stateMaxMb = envInt("STATE_MAX_MB", 12);
  if (stateMaxMb < 3) throw new Error("STATE_MAX_MB must be at least 3");

  return {
    controlPort: envInt("CONTROL_PORT", 8081),
    controlHost: envStr("CONTROL_HOST", "127.0.0.1"),
    controlPath: envStr("CONTROL_PATH", "/control"),

    httpPort: envInt("HTTP_PORT", 8080),
    httpHost: envStr("HTTP_HOST", "127.0.0.1"),
    httpDomain,
    publicScheme: scheme,
    publicTcpHost: envStr("PUBLIC_TCP_HOST", httpDomain),

    tcpBindHost: envStr("TCP_BIND_HOST", "0.0.0.0"),
    tcpPortMin,
    tcpPortMax,

    adminPort: envInt("ADMIN_PORT", 8082),
    adminHost: envStr("ADMIN_HOST", "127.0.0.1"),
    adminToken: process.env.ADMIN_TOKEN || null,

    streamWindow: envInt("STREAM_WINDOW", 256 * 1024),
    wsMaxBuffered: envInt("WS_MAX_BUFFERED", 8 * 1024 * 1024),
    heartbeatMs: envInt("HEARTBEAT_MS", 30_000),
    heartbeatMisses: envInt("HEARTBEAT_MISSES", 10),
    maxHttpHeadBytes: envInt("MAX_HTTP_HEAD_BYTES", 32 * 1024),

    // Relative to the working directory by default. An absolute /var/log path
    // needs root to create and a ReadWritePaths grant under systemd, which is a
    // lot of friction for `npm run dev`; deployments set the absolute path
    // explicitly in the env file.
    healthLogFile: envStr("HEALTH_LOG_FILE", "health.log") || null,
    healthLogMaxLines: envInt("HEALTH_LOG_MAX_LINES", 10_000),

    stateDir: envStr("STATE_DIR", "state"),
    stateMaxBytes: stateMaxMb * 1_000_000,
    reservedSubdomains: envStr("RESERVED_SUBDOMAINS", "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),

    tokens,
  };
}
