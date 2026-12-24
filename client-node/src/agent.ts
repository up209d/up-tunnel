import { networkInterfaces } from "node:os";

import { WebSocket } from "ws";

import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  guardLabel, targetLabel,
  type AgentConfig,
  type TunnelSpec,
} from "./config.js";
import { health } from "./healthlog.js";
import { log } from "./log.js";
import { ClientStream, type StreamPeer } from "./stream.js";
import {
  FRAME_NAMES,
  FrameType,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeFrame,
  encodeControl,
  encodeStreamJson,
  streamFrameJson,
  type Frame,
} from "./protocol.js";

export const CLIENT_ID = "uptunnel-node/0.1.0";

const HANDSHAKE_TIMEOUT_MS = 15_000;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/**
 * A session has to stay up this long before we treat it as healthy and reset the backoff.
 * Without this, a server that accepts connections and immediately drops them would be
 * hammered once a second forever, because every attempt "succeeded".
 */
const STABLE_SESSION_MS = 30_000;

/**
 * Refusals that mean "held by someone else right now", not "never allowed". The usual
 * holder is our own previous session, which the server has not reaped yet; it frees
 * the name within a heartbeat or two, so these are worth asking for again. Every other
 * code (forbidden, bad_request, too_many_tunnels) is a config problem and is not retried.
 */
const RETRYABLE_TUNNEL_ERRORS = new Set(["subdomain_taken", "port_taken", "no_ports_available"]);
export const TUNNEL_RETRY_MIN_MS = 1_000;
const TUNNEL_RETRY_MAX_MS = 30_000;

const WS_MAX_BUFFERED = 8 * 1024 * 1024;
const CONGESTION_POLL_MS = 25;

/** Credentials were rejected — retrying will never help, so stop. */
export class AuthError extends Error {}

export class Agent implements StreamPeer {
  private ws: WebSocket | null = null;
  private readonly streams = new Map<number, ClientStream>();
  /** tunnelId -> the spec we registered under it, so STREAM_OPEN knows where to dial. */
  private readonly tunnels = new Map<string, TunnelSpec>();
  /** reqId -> spec, pending a TUNNEL_OK or ERROR reply. */
  private readonly pending = new Map<string, TunnelSpec>();
  /** reqId -> delay before the next re-request of a refused tunnel, this session only. */
  private readonly retryDelays = new Map<string, number>();
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  /** reqIds the server refused for good this session (forbidden, bad_request, ...). */
  private readonly refused = new Set<string>();
  private sessionUp = false;
  private lastHealthyAt = Date.now();
  private window = 256 * 1024;
  private congested = false;
  private congestionTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(private readonly cfg: AgentConfig) {}

  // ---- lifecycle ------------------------------------------------------------

  async runForever(): Promise<void> {
    const stallCheck = this.startStallCheck();
    try {
      await this.reconnectLoop();
    } finally {
      if (stallCheck) clearInterval(stallCheck);
    }
  }

  /**
   * Healthy means there is nothing left for the agent to do on its own: a session is
   * up and every tunnel is either registered or refused for a reason retrying can't fix.
   * A permanently refused tunnel counts as settled — restarting would not change the
   * server's answer, and counting it would turn one bad config line into a restart loop.
   */
  private isHealthy(): boolean {
    return this.sessionUp && this.tunnels.size + this.refused.size >= this.cfg.tunnels.length;
  }

  /**
   * The reconnect loop and the tunnel retries cover every failure we have seen. This is
   * for the ones we haven't: some state that never recovers on its own, the kind that
   * otherwise ends with someone rebooting the machine. It is the counterpart of the
   * Pico's stall watchdog, minus the hardware.
   */
  private startStallCheck(): NodeJS.Timeout | null {
    const limit = this.cfg.stallTimeoutMs ?? 0;
    if (limit <= 0) return null;

    this.lastHealthyAt = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      if (this.isHealthy()) {
        this.lastHealthyAt = now;
        return;
      }
      const unhealthyMs = now - this.lastHealthyAt;
      if (unhealthyMs < limit) return;

      log.error(`no healthy session for ${Math.round(unhealthyMs / 1000)}s, starting over`);
      health("stalled", {
        unhealthySec: Math.round(unhealthyMs / 1000),
        sessionUp: this.sessionUp,
        tunnelsUp: this.tunnels.size,
        tunnelsWanted: this.cfg.tunnels.length,
      });
      // Restart the clock so the in-process fallback doesn't fire on every tick.
      this.lastHealthyAt = now;
      if (this.cfg.onStall) {
        this.cfg.onStall(unhealthyMs);
      } else {
        this.ws?.terminate();
      }
    }, Math.min(15_000, Math.max(1_000, Math.floor(limit / 4))));
    timer.unref();
    return timer;
  }

  private async reconnectLoop(): Promise<void> {
    let delay = RECONNECT_MIN_MS;

    while (!this.stopping) {
      const startedAt = Date.now();
      try {
        await this.session();
        if (this.stopping) return;
        log.warn("server closed the connection");
        health("session ended", {
          reason: "server closed the connection",
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        });
      } catch (err) {
        if (err instanceof AuthError) throw err;
        if (this.stopping) return;
        log.warn(`disconnected: ${(err as Error).message}`);
        health("session ended", {
          reason: (err as Error).message,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        });
      }

      // Only a session that actually held up earns a reset back to the minimum.
      if (Date.now() - startedAt >= STABLE_SESSION_MS) delay = RECONNECT_MIN_MS;

      // Jitter keeps a fleet of devices from all reconnecting on the same tick after a
      // server restart.
      const wait = delay * (0.7 + Math.random() * 0.6);
      log.info(`reconnecting in ${(wait / 1000).toFixed(0)}s`);
      await sleep(wait);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    }
  }

  stop(): void {
    this.stopping = true;
    this.ws?.close(1000, "client_shutdown");
  }

  private session(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      log.info(`connecting to ${this.cfg.server}`);
      health("connecting", { server: this.cfg.server });

      const ws = new WebSocket(this.cfg.server, {
        perMessageDeflate: false,
        maxPayload: 4 * 1024 * 1024,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        rejectUnauthorized: !this.cfg.insecure,
      });
      this.ws = ws;

      const pingIntervalMs = this.cfg.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
      const pingTimeoutMs = this.cfg.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;

      let settled = false;
      let handshook = false;
      let ping: NodeJS.Timeout | null = null;
      // Armed when a ping goes out, cleared by the pong. One outstanding deadline
      // is enough: it is the age of the *oldest* unanswered ping that matters.
      let pongDeadline: NodeJS.Timeout | null = null;
      let handshakeTimer: NodeJS.Timeout | null = null;
      let pingSentAt = 0;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (ping) clearInterval(ping);
        if (pongDeadline) clearTimeout(pongDeadline);
        if (handshakeTimer) clearTimeout(handshakeTimer);
        this.teardownSession();
        if (err) reject(err);
        else resolve();
      };

      ws.on("open", () => {
        ws.send(
          encodeControl(FrameType.Hello, {
            version: PROTOCOL_VERSION,
            token: this.cfg.token,
            name: this.cfg.name,
            client: CLIENT_ID,
            // Informational, so a headless box can be found on its own network
            // from the server's logs. See docs/PROTOCOL.md.
            lanIp: primaryLanIp(),
          }),
          { binary: true },
        );
        handshakeTimer = setTimeout(() => {
          if (!handshook) {
            ws.terminate();
            finish(new Error("server did not answer the handshake"));
          }
        }, HANDSHAKE_TIMEOUT_MS);
      });

      ws.on("pong", () => {
        if (pongDeadline) {
          clearTimeout(pongDeadline);
          pongDeadline = null;
        }
        health("server pong", { rttMs: pingSentAt ? Date.now() - pingSentAt : undefined });
      });

      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          log.warn("ignoring a non-binary frame from the server");
          return;
        }
        const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);

        let frame: Frame;
        try {
          frame = decodeFrame(buf);
        } catch (err) {
          if (err instanceof ProtocolError) {
            log.warn(`bad frame from server: ${err.message}`);
            return;
          }
          // Thrown from an event handler, this would escape runForever() and kill the
          // process — no reconnect at all. Drop the session and let the loop retry.
          log.error(`failed to decode a frame: ${(err as Error).message}`);
          ws.terminate();
          return;
        }

        if (!handshook) {
          const fatal = this.handleHandshake(frame);
          if (fatal) {
            ws.close(1000, "handshake_failed");
            finish(fatal);
            return;
          }
          handshook = true;
          this.sessionUp = true;
          if (handshakeTimer) clearTimeout(handshakeTimer);

          this.registerTunnels();

          // Our own liveness check, independent of the server's. Detects a black-holed
          // link (sleeping laptop, dropped LTE) rather than waiting on TCP timeouts.
          if (pingIntervalMs > 0) {
            ping = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return;
              pingSentAt = Date.now();
              ws.ping();
              if (pingTimeoutMs > 0 && !pongDeadline) {
                pongDeadline = setTimeout(() => {
                  log.warn("server missed heartbeat, reconnecting");
                  health("server missed heartbeat, reconnecting", { timeoutSec: pingTimeoutMs / 1000 });
                  ws.terminate();
                }, pingTimeoutMs);
              }
            }, pingIntervalMs);
          }
          health("session up", {
            server: this.cfg.server,
            lanIp: primaryLanIp(),
            pingSec: pingIntervalMs / 1000,
            pingTimeoutSec: pingTimeoutMs / 1000,
          });
          return;
        }

        try {
          this.handleFrame(frame);
        } catch (err) {
          log.error(`error handling ${FRAME_NAMES[frame.type] ?? frame.type}: ${(err as Error).message}`);
          ws.terminate();
        }
      });

      ws.on("close", (code) => {
        if (code === 4001 || code === 4002) {
          finish(new AuthError(`server rejected the connection (code ${code})`));
          return;
        }
        finish();
      });

      ws.on("error", (err) => finish(err));
    });
  }

  private handleHandshake(frame: Frame): Error | null {
    if (frame.kind !== "control") return new Error("expected a control frame during handshake");

    if (frame.type === FrameType.Error) {
      const code = String(frame.body.code ?? "error");
      const message = String(frame.body.message ?? "");
      if (code === "unauthorized" || code === "bad_version") {
        return new AuthError(`${code}: ${message}`);
      }
      return new Error(`handshake failed: ${code} ${message}`);
    }

    if (frame.type !== FrameType.HelloOk) {
      return new Error(`expected HELLO_OK, got ${FRAME_NAMES[frame.type] ?? frame.type}`);
    }

    const advertised = Number(frame.body.streamWindow);
    if (Number.isInteger(advertised) && advertised > 0) this.window = advertised;
    log.info(
      `connected as ${this.cfg.name} (agent ${frame.body.agentId ?? "?"}, ` +
        `window ${Math.round(this.window / 1024)}KiB)`,
    );
    return null;
  }

  private registerTunnels(): void {
    this.cfg.tunnels.forEach((spec, i) => this.requestTunnel(String(i), spec));
  }

  private requestTunnel(reqId: string, spec: TunnelSpec): void {
    this.pending.set(reqId, spec);
    const body: Record<string, unknown> = {
      reqId,
      kind: spec.kind,
      target: { host: spec.targetHost, port: spec.targetPort },
    };
    if (spec.subdomain) body.subdomain = spec.subdomain;
    if (spec.kind === "tcp" && spec.remotePort) body.remotePort = spec.remotePort;
    this.send(encodeControl(FrameType.OpenTunnel, body));
  }

  /**
   * Without this, a refused tunnel stays refused for the life of the session: the
   * agent looks connected, the server shows it online, and nothing routes until
   * someone restarts it. That is what a reconnect racing its own stale session did.
   */
  private scheduleTunnelRetry(reqId: string, spec: TunnelSpec, code: string): void {
    const delay = this.retryDelays.get(reqId) ?? TUNNEL_RETRY_MIN_MS;
    this.retryDelays.set(reqId, Math.min(delay * 2, TUNNEL_RETRY_MAX_MS));
    log.warn(`${spec.name}: retrying in ${(delay / 1000).toFixed(0)}s`);
    health("tunnel refused, retrying", { tunnel: spec.name, code, retrySec: delay / 1000 });

    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      // The session may have ended meanwhile; the next one registers everything anyway.
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this.requestTunnel(reqId, spec);
    }, delay);
    this.retryTimers.add(timer);
  }

  // ---- frames ---------------------------------------------------------------

  private handleFrame(frame: Frame): void {
    if (frame.kind === "control") {
      switch (frame.type) {
        case FrameType.TunnelOk:
          this.onTunnelOk(frame.body);
          return;
        case FrameType.Error:
          this.onError(frame.body);
          return;
        default:
          log.debug(`ignoring control frame ${FRAME_NAMES[frame.type] ?? frame.type}`);
          return;
      }
    }

    if (frame.type === FrameType.StreamOpen) {
      this.onStreamOpen(frame.streamId, streamFrameJson(frame.payload));
      return;
    }

    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      // The server may still be draining a stream we already tore down.
      if (frame.type !== FrameType.StreamReset) {
        this.send(
          encodeStreamJson(FrameType.StreamReset, frame.streamId, { code: "unknown_stream" }),
        );
      }
      return;
    }

    switch (frame.type) {
      case FrameType.StreamData:
        stream.onData(frame.payload);
        return;
      case FrameType.StreamEof:
        stream.onEof();
        return;
      case FrameType.StreamAck:
        if (frame.payload.length >= 4) stream.onAck(frame.payload.readUInt32BE(0));
        return;
      case FrameType.StreamReset:
        stream.onReset();
        return;
      default:
        log.debug(`ignoring stream frame ${FRAME_NAMES[frame.type] ?? frame.type}`);
    }
  }

  private onTunnelOk(body: Record<string, unknown>): void {
    const reqId = String(body.reqId ?? "");
    const spec = this.pending.get(reqId);
    this.pending.delete(reqId);

    this.retryDelays.delete(reqId);

    const tunnelId = String(body.tunnelId ?? "");
    if (spec && tunnelId) this.tunnels.set(tunnelId, spec);

    const where = body.publicUrl ?? `${body.publicHost ?? "?"}:${body.publicPort ?? "?"}`;
    const name = (spec?.name ?? "?").padEnd(10);
    const needs = spec ? guardLabel(spec) : null;
    const guard = needs ? `  (requires ${needs})` : "";
    log.info(`${name} ${where}  ->  ${spec ? targetLabel(spec) : "?"}${guard}`);
  }

  private onError(body: Record<string, unknown>): void {
    const reqId = String(body.reqId ?? "");
    const spec = this.pending.get(reqId);
    this.pending.delete(reqId);
    const label = spec?.name ?? "server";
    const code = String(body.code ?? "error");
    log.error(`${label}: ${body.message ?? ""} (${code})`);
    if (!spec) return;
    if (RETRYABLE_TUNNEL_ERRORS.has(code)) this.scheduleTunnelRetry(reqId, spec, code);
    else this.refused.add(reqId);
  }

  private onStreamOpen(streamId: number, meta: Record<string, unknown>): void {
    const spec = this.tunnels.get(String(meta.tunnelId ?? ""));
    if (!spec) {
      this.send(encodeStreamJson(FrameType.StreamReset, streamId, { code: "unknown_tunnel" }));
      return;
    }
    const stream = new ClientStream(streamId, spec, this, this.window);
    this.streams.set(streamId, stream);
    if (this.congested) stream.setGlobalPause(true);
    stream.open();
  }

  // ---- StreamPeer -----------------------------------------------------------

  send(frame: Buffer): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(frame, { binary: true });
    this.checkCongestion();
  }

  onStreamFinished(id: number): void {
    this.streams.delete(id);
    log.debug(`stream ${id}: closed`);
  }

  // ---- congestion -----------------------------------------------------------

  private checkCongestion(): void {
    const ws = this.ws;
    if (!ws || this.congested || ws.bufferedAmount <= WS_MAX_BUFFERED) return;

    this.congested = true;
    log.warn(`uplink congested (${ws.bufferedAmount} bytes queued), pausing all streams`);
    for (const stream of this.streams.values()) stream.setGlobalPause(true);

    const lowWater = Math.floor(WS_MAX_BUFFERED / 2);
    this.congestionTimer = setInterval(() => {
      if (!this.ws || this.ws.bufferedAmount <= lowWater) this.clearCongestion();
    }, CONGESTION_POLL_MS);
  }

  private clearCongestion(): void {
    if (this.congestionTimer) {
      clearInterval(this.congestionTimer);
      this.congestionTimer = null;
    }
    if (!this.congested) return;
    this.congested = false;
    for (const stream of this.streams.values()) stream.setGlobalPause(false);
  }

  private teardownSession(): void {
    this.clearCongestion();
    for (const stream of [...this.streams.values()]) stream.destroy("peer_reset");
    this.streams.clear();
    this.tunnels.clear();
    this.pending.clear();
    for (const timer of this.retryTimers) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryDelays.clear();
    this.refused.clear();
    this.sessionUp = false;
    this.ws = null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Best guess at this host's address on its own LAN, reported in HELLO so the
 * server's log can answer "where is this machine on the network". Purely
 * informational; the server never routes on it. Null on a host with no
 * non-loopback interface, which is fine — the field is optional.
 */
function primaryLanIp(): string | null {
  try {
    for (const addrs of Object.values(networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family === "IPv4" && !a.internal) return a.address;
      }
    }
  } catch {
    /* not worth failing a connection over */
  }
  return null;
}
