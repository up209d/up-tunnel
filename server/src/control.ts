import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import { AgentSession } from "./agent.js";
import type { Config } from "./config.js";
import { health } from "./healthlog.js";
import { cleanText } from "./keys.js";
import { logger } from "./log.js";
import {
  FrameType,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeFrame,
  encodeControl,
  type Frame,
} from "./protocol.js";
import type { Registry } from "./registry.js";
import { State } from "./state.js";
import type { EndReason } from "./stats.js";
import type { TokenEntry } from "./tokens.js";
import { TunnelError } from "./types.js";

const log = logger("control");

/** An agent that connects but never says HELLO is dropped after this long. */
const HELLO_TIMEOUT_MS = 10_000;

const CLOSE_BAD_REQUEST = 4000;
const CLOSE_UNAUTHORIZED = 4001;
const CLOSE_BAD_VERSION = 4002;
/** Not 4001: agents give up for good on that one, and an unblocked device should return. */
const CLOSE_BLOCKED = 4003;
const CLOSE_RECONNECT = 4004;

/** Constant-time token comparison over SHA-256 digests, so lengths never leak. */
function tokenMatches(candidate: string, known: string): boolean {
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(known).digest();
  return timingSafeEqual(a, b);
}

/**
 * Accept an agent-supplied display string, or null. Length-capped and stripped
 * of anything that would break a log line or smuggle control characters.
 * 45 chars covers a full IPv6 literal.
 */
function cleanLabel(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, max);
  return cleaned.length > 0 ? cleaned : null;
}

function findToken(cfg: Config, presented: unknown): TokenEntry | null {
  if (typeof presented !== "string" || presented.length === 0) return null;
  let found: TokenEntry | null = null;
  // Check every entry so timing doesn't reveal which token matched.
  for (const entry of cfg.tokens) {
    if (tokenMatches(presented, entry.token)) found = entry;
  }
  return found;
}

export class ControlPlane {
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private readonly sessions = new Set<AgentSession>();

  constructor(
    private readonly cfg: Config,
    private readonly registry: Registry,
    private readonly state: State = State.memory(),
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      // Tunnel payloads are usually already-compressed HTTP bodies; deflate would burn
      // CPU and add latency for nothing.
      perMessageDeflate: false,
      maxPayload: 4 * 1024 * 1024,
    });

    this.http = createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    });

    this.http.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket as Duplex, head));
  }

  get agents(): Iterable<AgentSession> {
    return this.sessions;
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = (req.url ?? "/").split("?")[0];
    if (path !== this.cfg.controlPath) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    // Behind nginx the socket peer is the proxy, so prefer the forwarded client address.
    const forwarded = (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim();
    const remoteAddr = forwarded || req.socket.remoteAddress || "unknown";

    let session: AgentSession | null = null;
    // Consecutive pings with no answer. Reset by anything that proves the agent
    // is still processing us, not just by a pong.
    let misses = 0;
    let pingSentAt = 0;
    const openedAt = Date.now();

    const helloTimer = setTimeout(() => {
      if (!session) {
        log.warn("no HELLO received, closing", { remoteAddr });
        ws.close(CLOSE_BAD_REQUEST, "hello_timeout");
      }
    }, HELLO_TIMEOUT_MS);

    ws.on("pong", () => {
      misses = 0;
      if (session && pingSentAt) {
        this.state.stats.latency(session.tokenName, session.clientName, Date.now() - pingSentAt);
      }
      health("agent pong", {
        agentId: session?.id,
        name: session?.clientName,
        rttMs: pingSentAt ? Date.now() - pingSentAt : undefined,
      });
    });

    // An agent that is sending us frames, or pinging us on its own schedule, is
    // demonstrably alive — counting only pongs meant a device could be actively
    // serving traffic and still get terminated for one lost control frame.
    ws.on("ping", () => {
      misses = 0;
    });

    ws.on("message", (data, isBinary) => {
      misses = 0;
      if (!isBinary) {
        this.reject(ws, CLOSE_BAD_REQUEST, "bad_request", "frames must be binary");
        return;
      }
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);

      let frame: Frame;
      try {
        frame = decodeFrame(buf);
      } catch (err) {
        if (err instanceof ProtocolError) {
          this.reject(ws, CLOSE_BAD_REQUEST, "bad_request", err.message);
          return;
        }
        throw err;
      }

      if (!session) {
        if (frame.kind !== "control" || frame.type !== FrameType.Hello) {
          this.reject(ws, CLOSE_BAD_REQUEST, "bad_request", "expected HELLO first");
          return;
        }
        session = this.handshake(ws, frame.body, remoteAddr);
        if (session) clearTimeout(helloTimer);
        return;
      }

      session.handleFrame(frame);
    });

    let heartbeatLost = false;
    const teardown = (code?: number) => {
      clearTimeout(helloTimer);
      session?.destroy(
        heartbeatLost ? "heartbeat_lost" : code === 1000 || code === 1001 ? "agent_stopped" : "connection_lost",
      );
    };

    ws.on("close", (code, reason) => {
      health("agent disconnected", {
        agentId: session?.id,
        name: session?.clientName,
        lanIp: session?.lanIp,
        remoteAddr,
        uptimeSec: Math.round((Date.now() - openedAt) / 1000),
        code,
        reason: reason.toString() || undefined,
      });
      teardown(code);
    });
    ws.on("error", (err) => {
      log.warn("websocket error", { remoteAddr, err: err.message });
      health("agent socket error", {
        agentId: session?.id,
        name: session?.clientName,
        remoteAddr,
        err: err.message,
      });
      teardown();
    });

    // Per-connection liveness. `misses` counts consecutive ticks with nothing
    // back from the agent at all; anything inbound resets it. Terminating on the
    // first miss used to free the agent's subdomain over a single dropped
    // control frame, which the device could not see (no RST comes back through
    // a black-holed NAT) and which surfaced as an unexplained 502.
    const ping = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        clearInterval(ping);
        return;
      }
      if (misses >= this.cfg.heartbeatMisses) {
        log.warn("agent missed heartbeat, terminating", { remoteAddr, misses });
        health("agent heartbeat lost, terminating", {
          agentId: session?.id,
          name: session?.clientName,
          lanIp: session?.lanIp,
          remoteAddr,
          misses,
          uptimeSec: Math.round((Date.now() - openedAt) / 1000),
        });
        clearInterval(ping);
        heartbeatLost = true;
        ws.terminate();
        return;
      }
      if (misses > 0) {
        health("agent heartbeat miss", {
          agentId: session?.id,
          name: session?.clientName,
          misses,
          allowed: this.cfg.heartbeatMisses,
        });
      }
      misses += 1;
      pingSentAt = Date.now();
      ws.ping();
    }, this.cfg.heartbeatMs);
    ws.on("close", () => clearInterval(ping));
  }

  private reject(ws: WebSocket, code: number, errCode: string, message: string): void {
    try {
      ws.send(encodeControl(FrameType.Error, { code: errCode, message }), { binary: true });
    } catch {
      /* socket already gone */
    }
    ws.close(code, errCode);
  }

  private handshake(
    ws: WebSocket,
    body: Record<string, unknown>,
    remoteAddr: string,
  ): AgentSession | null {
    const version = Number(body.version);
    if (version !== PROTOCOL_VERSION) {
      this.reject(
        ws,
        CLOSE_BAD_VERSION,
        "bad_version",
        `server speaks protocol v${PROTOCOL_VERSION}, agent offered v${body.version}`,
      );
      return null;
    }

    const token = findToken(this.cfg, body.token);
    if (!token) {
      log.warn("rejected unknown token", { remoteAddr, name: body.name });
      health("agent rejected", {
        remoteAddr,
        name: cleanLabel(body.name, 64),
        reason: "unauthorized",
      });
      this.state.stats.event(
        { type: "rejected", device: cleanText(body.name, 64) || undefined, detail: remoteAddr.slice(0, 64) },
        true,
      );
      this.reject(ws, CLOSE_UNAUTHORIZED, "unauthorized", "token not recognised");
      return null;
    }

    const name = cleanText(body.name, 64) || token.name;
    if (this.state.policy.isBlocked(token.name, name)) {
      log.info("refused a blocked device", { name, token: token.name, remoteAddr });
      health("agent rejected", { remoteAddr, name, token: token.name, reason: "blocked" });
      this.state.stats.event({ type: "blocked_attempt", token: token.name, device: name }, true);
      this.reject(ws, CLOSE_BLOCKED, "blocked", "this device is blocked on the server");
      return null;
    }

    const session = new AgentSession(ws, token, remoteAddr, this.cfg, {
      onOpenTunnel: (agent, req) => void this.openTunnel(agent, req),
      onCloseTunnel: (agent, req) => this.closeTunnel(agent, req),
      onStreamClosed: (tunnel, stream, visitor) => {
        this.state.countTraffic(tunnel);
        if (!this.state.settings.data.visitorLog) return;
        this.state.visitors.add({
          ...visitor,
          tunnel: this.registry.publicAddress(tunnel),
          durationMs: Date.now() - stream.openedAt,
          bytesIn: stream.bytesToAgent,
          bytesOut: stream.bytesFromAgent,
        });
      },
      onClosed: (agent, reason) => {
        this.sessions.delete(agent);
        this.registry.closeAllFor(agent);
        this.state.stats.disconnected(agent.tokenName, agent.clientName, reason);
      },
    });

    session.clientName = name;
    session.clientVersion = cleanText(body.client, 64) || session.clientVersion;
    // Agent-supplied and therefore untrusted: recorded for humans, never used
    // for routing or auth. Bounded so a hostile agent cannot bloat the log.
    session.lanIp = cleanLabel(body.lanIp, 45);
    session.lanPort = typeof body.lanPort === "number" && Number.isInteger(body.lanPort)
      && body.lanPort > 0 && body.lanPort < 65536 ? body.lanPort : null;

    // Must happen before HELLO_OK: the agent re-registers its tunnels as soon as
    // it sees it, and they have to be free by then.
    this.evictPrevious(session);

    this.sessions.add(session);
    this.state.stats.connected({
      token: token.name,
      name,
      remoteAddr,
      lanIp: session.lanIp,
      lanPort: session.lanPort,
      client: session.clientVersion,
    });
    session.send(
      encodeControl(FrameType.HelloOk, {
        agentId: session.id,
        heartbeatMs: this.cfg.heartbeatMs,
        streamWindow: this.cfg.streamWindow,
        httpDomain: this.cfg.httpDomain,
        serverVersion: PROTOCOL_VERSION,
      }),
    );
    log.info("agent connected", {
      agentId: session.id,
      name: session.clientName,
      token: token.name,
      remoteAddr,
      lanIp: session.lanIp,
      client: session.clientVersion,
    });
    health("agent connected", {
      agentId: session.id,
      name: session.clientName,
      token: token.name,
      remoteAddr,
      // The reason this is written down on every reconnect: the Pico is
      // headless, so this file is the only place its DHCP address shows up.
      lanIp: session.lanIp,
      lanPort: session.lanPort,
      client: session.clientVersion,
    });
    return session;
  }

  /**
   * A device that reconnects usually does so because its link died, and the
   * server is typically the last to notice: with no RST through a black-holed
   * NAT, the old socket looks alive until heartbeatMisses pings go unanswered
   * (minutes). Until then the old session holds the device's subdomains and
   * ports, and every tunnel the new session asks for is refused as taken.
   *
   * The new HELLO is proof the device has moved on, so the older session with
   * the same token and name is dropped on the spot. Two machines sharing one
   * token *and* one name would evict each other on every reconnect — give each
   * device its own name.
   */
  private evictPrevious(fresh: AgentSession): void {
    for (const old of [...this.sessions]) {
      if (old === fresh || old.isClosed) continue;
      if (old.token !== fresh.token || old.clientName !== fresh.clientName) continue;

      log.warn("agent reconnected while its previous session was still open, replacing it", {
        name: fresh.clientName,
        previous: old.id,
        replacement: fresh.id,
        previousAddr: old.remoteAddr,
        remoteAddr: fresh.remoteAddr,
      });
      health("agent superseded", {
        name: fresh.clientName,
        previousId: old.id,
        replacementId: fresh.id,
        previousAddr: old.remoteAddr,
        remoteAddr: fresh.remoteAddr,
        previousUptimeSec: Math.round((Date.now() - old.connectedAt) / 1000),
        previousTunnels: old.tunnels.size,
      });
      old.evict();
    }
  }

  private async openTunnel(agent: AgentSession, body: Record<string, unknown>): Promise<void> {
    const reqId = typeof body.reqId === "string" ? body.reqId : undefined;
    try {
      const req = this.registry.parseRequest(body);
      const tunnel = await this.registry.open(agent, req);
      const ok: Record<string, unknown> = { reqId, tunnelId: tunnel.id, kind: tunnel.kind };
      if (tunnel.kind === "http") {
        ok.subdomain = tunnel.subdomain;
        ok.publicUrl = this.registry.publicUrl(tunnel);
      } else {
        ok.publicPort = tunnel.publicPort;
        ok.publicHost = this.registry.publicHost(tunnel);
        if (tunnel.subdomain) ok.subdomain = tunnel.subdomain;
      }
      agent.send(encodeControl(FrameType.TunnelOk, ok));
    } catch (err) {
      const code = err instanceof TunnelError ? err.code : "bad_request";
      const message = (err as Error).message;
      agent.logger.warn("tunnel request rejected", { code, message });
      if (code !== "agent_gone") {
        this.state.stats.event(
          { type: "tunnel_refused", token: agent.tokenName, device: agent.clientName, detail: message.slice(0, 200) },
          true,
        );
      }
      agent.send(encodeControl(FrameType.Error, { reqId, code, message }));
    }
  }

  private closeTunnel(agent: AgentSession, body: Record<string, unknown>): void {
    const id = typeof body.tunnelId === "string" ? body.tunnelId : "";
    const tunnel = agent.tunnels.get(id);
    if (!tunnel) {
      agent.send(
        encodeControl(FrameType.Error, { code: "bad_request", message: `no such tunnel ${id}` }),
      );
      return;
    }
    this.registry.close(tunnel);
  }

  /** Drops one device; it reconnects by itself. False if it was not connected. */
  reconnect(token: string, name: string): boolean {
    return this.dismissDevice(token, name, CLOSE_RECONNECT, "reconnect_requested", "reconnect_requested");
  }

  /** Drops one device that policy now refuses. */
  dropBlocked(token: string, name: string): boolean {
    return this.dismissDevice(token, name, CLOSE_BLOCKED, "blocked", "blocked");
  }

  private dismissDevice(token: string, name: string, code: number, message: string, reason: EndReason): boolean {
    let found = false;
    for (const s of [...this.sessions]) {
      if (s.tokenName !== token || s.clientName !== name) continue;
      s.dismiss(code, message, reason);
      found = true;
    }
    return found;
  }

  /** Drops every device on a token whose grants changed or were withdrawn. */
  dropToken(token: TokenEntry, reason: "token_revoked" | "token_changed"): void {
    for (const s of [...this.sessions]) {
      if (s.token !== token) continue;
      s.dismiss(reason === "token_revoked" ? CLOSE_UNAUTHORIZED : CLOSE_RECONNECT, reason, reason);
    }
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.http.once("error", reject);
      this.http.listen(this.cfg.controlPort, this.cfg.controlHost, () => {
        log.info("control plane listening", {
          addr: `${this.cfg.controlHost}:${this.cfg.controlPort}${this.cfg.controlPath}`,
        });
        resolve();
      });
    });
  }

  /** Ends every session. Separate from close() so state can be saved before waiting on sockets. */
  dismissAll(): void {
    for (const session of [...this.sessions]) session.dismiss(1001, "server_shutdown", "server_stopped");
  }

  async close(): Promise<void> {
    this.dismissAll();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }
}
