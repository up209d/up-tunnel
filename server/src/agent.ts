import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";

import { WebSocket } from "ws";

import type { Config } from "./config.js";
import { logger, type Logger } from "./log.js";
import { FrameType, encodeStreamJson, type Frame } from "./protocol.js";
import { Stream, type StreamPeer } from "./stream.js";
import type { EndReason } from "./stats.js";
import type { TokenEntry } from "./tokens.js";
import type { Tunnel } from "./types.js";

const MAX_STREAM_ID = 0xffff_fffe;

/** How often we re-check a congested socket before letting streams flow again. */
const CONGESTION_POLL_MS = 25;

/** How long a dismissed agent gets to answer the close before the socket is cut. */
const CLOSE_GRACE_MS = 3_000;

/** Who is on the public side of a stream, as far as the frontend could tell. */
export interface Visitor {
  ip: string;
  method: string;
  path: string;
  userAgent: string;
}

export interface AgentSessionHooks {
  onOpenTunnel(agent: AgentSession, body: Record<string, unknown>): void;
  onCloseTunnel(agent: AgentSession, body: Record<string, unknown>): void;
  onStreamClosed(tunnel: Tunnel, stream: Stream, visitor: Visitor): void;
  /** Exactly once per session, whichever way it ended. */
  onClosed(agent: AgentSession, reason: EndReason): void;
}

/**
 * One connected device. Owns the WebSocket, the streams multiplexed over it, and the
 * tunnels registered through it.
 */
export class AgentSession implements StreamPeer {
  readonly id = `ag_${randomBytes(6).toString("hex")}`;
  readonly connectedAt = Date.now();
  readonly tunnels = new Map<string, Tunnel>();

  private readonly streams = new Map<number, Stream>();
  /** streamId -> tunnel, so we can decrement the right counter when a stream ends. */
  private readonly streamTunnels = new Map<number, Tunnel>();
  private readonly streamVisitors = new Map<number, Visitor>();
  private nextStreamId = 1;
  private congested = false;
  private congestionTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private readonly log: Logger;

  /** Set by HELLO; the client-declared label, distinct from the token's label. */
  clientName: string;
  clientVersion = "unknown";
  /** The token's label when this session began; a reload may rename the token meanwhile. */
  readonly tokenName: string;
  /**
   * Also from HELLO: the address the agent believes it has on its own LAN, and
   * the port it serves there. Purely informational — it is how you find a
   * headless device on your network. Agent-supplied, so never trusted for
   * routing or auth.
   */
  lanIp: string | null = null;
  lanPort: number | null = null;

  constructor(
    private readonly ws: WebSocket,
    readonly token: TokenEntry,
    readonly remoteAddr: string,
    private readonly cfg: Config,
    private readonly hooks: AgentSessionHooks,
  ) {
    this.clientName = token.name;
    this.tokenName = token.name;
    this.log = logger("agent").child(this.id);
  }

  get logger(): Logger {
    return this.log;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  send(frame: Buffer): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(frame, { binary: true });
    this.checkCongestion();
  }

  // ---- streams --------------------------------------------------------------

  /**
   * Bridges an accepted public connection to the agent. `preread` is any bytes already
   * consumed from the socket (the HTTP frontend peeks the request head).
   */
  openStream(tunnel: Tunnel, socket: Socket, preread?: Buffer, visitor?: Visitor): Stream | null {
    const id = this.allocStreamId();
    if (id === null) {
      this.log.error("stream id space exhausted, dropping connection");
      socket.destroy();
      return null;
    }

    const remoteAddr = `${socket.remoteAddress ?? "?"}:${socket.remotePort ?? 0}`;
    this.send(
      encodeStreamJson(FrameType.StreamOpen, id, { tunnelId: tunnel.id, remoteAddr }),
    );

    const stream = new Stream(id, socket, this, tunnel, this.cfg.streamWindow);
    this.streams.set(id, stream);
    this.streamTunnels.set(id, tunnel);
    this.streamVisitors.set(
      id,
      visitor ?? { ip: plainIp(socket.remoteAddress), method: "", path: "", userAgent: "" },
    );
    tunnel.openConns += 1;
    tunnel.totalConns += 1;

    if (this.congested) stream.setGlobalPause(true);
    if (preread && preread.length > 0) stream.writePreread(preread);
    socket.resume();

    this.log.debug("stream opened", { streamId: id, tunnel: tunnel.id, from: remoteAddr });
    return stream;
  }

  onStreamFinished(id: number): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.streams.delete(id);
    const tunnel = this.streamTunnels.get(id);
    if (tunnel) {
      tunnel.openConns = Math.max(0, tunnel.openConns - 1);
      this.streamTunnels.delete(id);
      this.hooks.onStreamClosed(tunnel, stream, this.streamVisitors.get(id)!);
    }
    this.streamVisitors.delete(id);
    this.log.debug("stream closed", { streamId: id });
  }

  /** Cuts every live connection through one tunnel, leaving the others alone. */
  endStreams(tunnel: Tunnel): void {
    this.cut(tunnel, "tunnel_paused", () => true);
  }

  /** Cuts the connections that came from another machine. */
  endOutsideStreams(tunnel: Tunnel): void {
    this.cut(tunnel, "port_local_only", (stream) => !stream.local);
  }

  private cut(tunnel: Tunnel, reason: string, which: (stream: Stream) => boolean): void {
    for (const [id, t] of [...this.streamTunnels]) {
      const stream = this.streams.get(id);
      if (t === tunnel && stream && which(stream)) stream.destroy(reason);
    }
  }

  private allocStreamId(): number | null {
    for (let i = 0; i < 1024; i++) {
      const id = this.nextStreamId;
      this.nextStreamId = this.nextStreamId >= MAX_STREAM_ID ? 1 : this.nextStreamId + 1;
      if (!this.streams.has(id)) return id;
    }
    return null;
  }

  // ---- inbound frames -------------------------------------------------------

  handleFrame(frame: Frame): void {
    // A dismissed agent can still have frames in flight; they must not register tunnels.
    if (this.closed) return;
    if (frame.kind === "control") {
      switch (frame.type) {
        case FrameType.OpenTunnel:
          this.hooks.onOpenTunnel(this, frame.body);
          return;
        case FrameType.CloseTunnel:
          this.hooks.onCloseTunnel(this, frame.body);
          return;
        case FrameType.Error:
          this.log.warn("agent reported an error", frame.body);
          return;
        default:
          // Unknown types are ignored so newer agents can add frames safely.
          this.log.debug("ignoring unknown control frame", { type: frame.type });
          return;
      }
    }

    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      // Racing close: the public socket went away while the agent was still writing.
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
        this.log.debug("ignoring unknown stream frame", { type: frame.type });
    }
  }

  // ---- congestion on the shared socket --------------------------------------

  private checkCongestion(): void {
    if (this.congested || this.ws.bufferedAmount <= this.cfg.wsMaxBuffered) return;

    this.congested = true;
    this.log.warn("agent socket congested, pausing all streams", {
      buffered: this.ws.bufferedAmount,
      streams: this.streams.size,
    });
    for (const s of this.streams.values()) s.setGlobalPause(true);

    const lowWater = Math.floor(this.cfg.wsMaxBuffered / 2);
    this.congestionTimer = setInterval(() => {
      if (this.closed || this.ws.bufferedAmount <= lowWater) {
        this.clearCongestion();
      }
    }, CONGESTION_POLL_MS);
  }

  private clearCongestion(): void {
    if (this.congestionTimer) {
      clearInterval(this.congestionTimer);
      this.congestionTimer = null;
    }
    if (!this.congested) return;
    this.congested = false;
    for (const s of this.streams.values()) s.setGlobalPause(false);
  }

  // ---- teardown -------------------------------------------------------------

  private close(code: number, reason: string): void {
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
  }

  /**
   * Drop this session right now, without waiting on a peer that may never answer
   * a close handshake, and release its tunnels before returning. Used when the
   * same device reconnects while this (dead) session still holds its tunnels.
   */
  evict(): void {
    if (this.closed) return;
    this.ws.terminate();
    this.destroy("replaced");
  }

  /** Ends the session on the server's initiative and frees its tunnels at once. */
  dismiss(code: number, message: string, reason: EndReason): void {
    if (this.closed) return;
    this.destroy(reason);
    this.close(code, message);
    setTimeout(() => this.ws.terminate(), CLOSE_GRACE_MS).unref();
  }

  /** Called once the WebSocket is gone: tear down streams and release tunnels. */
  destroy(reason: EndReason): void {
    if (this.closed) return;
    this.clearCongestion();
    for (const stream of [...this.streams.values()]) stream.destroy("agent_gone");
    this.closed = true;
    this.streams.clear();
    this.streamTunnels.clear();
    this.streamVisitors.clear();
    this.hooks.onClosed(this, reason);
    this.log.info("agent disconnected", {
      name: this.clientName,
      uptimeSec: Math.round((Date.now() - this.connectedAt) / 1000),
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

/** Node reports IPv4 peers of a dual-stack listener as ::ffff:1.2.3.4. */
export function plainIp(address: string | undefined): string {
  return (address ?? "").replace(/^::ffff:(?=\d+\.)/, "");
}
