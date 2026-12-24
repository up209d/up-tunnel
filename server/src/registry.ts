import { randomBytes } from "node:crypto";

import type { Config } from "./config.js";
import { health } from "./healthlog.js";
import { tunnelKey } from "./keys.js";
import { logger } from "./log.js";
import type { AgentSession } from "./agent.js";
import { State } from "./state.js";
import { subdomainAllowed } from "./tokens.js";
import { TunnelError, type OpenTunnelRequest, type Tunnel } from "./types.js";

const log = logger("registry");

/** Labels that would shadow the control plane or be confusing in URLs. */
const RESERVED_SUBDOMAINS = new Set(["www", "api", "admin", "tunnel", "control", "status", "tunnel-ui"]);
const SUBDOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const DEFAULT_MAX_TUNNELS = 32;

export type TcpBinder = (tunnel: Tunnel) => Promise<void>;

/**
 * Single source of truth for which tunnels exist and what they are reachable at.
 *
 * Subdomains and public ports are claimed here; the actual TCP listener is created by the
 * injected binder so this module stays free of socket handling.
 */
export class Registry {
  private readonly byId = new Map<string, Tunnel>();
  private readonly bySubdomain = new Map<string, Tunnel>();
  private readonly byPort = new Map<number, Tunnel>();
  private nextPortHint: number;

  constructor(
    private readonly cfg: Config,
    private readonly bindTcp: TcpBinder,
    private readonly state: State = State.memory(),
  ) {
    this.nextPortHint = cfg.tcpPortMin;
  }

  get tunnels(): Iterable<Tunnel> {
    return this.byId.values();
  }

  get size(): number {
    return this.byId.size;
  }

  lookupHttp(subdomain: string): Tunnel | undefined {
    return this.bySubdomain.get(subdomain);
  }

  lookupPort(port: number): Tunnel | undefined {
    return this.byPort.get(port);
  }

  parseRequest(body: Record<string, unknown>): OpenTunnelRequest {
    const kind = body.kind;
    if (kind !== "http" && kind !== "tcp") {
      throw new TunnelError("bad_request", `kind must be "http" or "tcp"`);
    }

    const rawTarget = (body.target ?? {}) as Record<string, unknown>;
    const targetPort = Number(rawTarget.port);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      throw new TunnelError("bad_request", "target.port must be a port number");
    }
    const targetHost = typeof rawTarget.host === "string" && rawTarget.host ? rawTarget.host : "127.0.0.1";

    const req: OpenTunnelRequest = {
      kind,
      target: { host: targetHost, port: targetPort },
    };
    if (typeof body.reqId === "string") req.reqId = body.reqId;

    const sub = typeof body.subdomain === "string" ? body.subdomain.toLowerCase().trim() : "";
    if (kind === "http" && !sub) {
      throw new TunnelError("bad_request", "http tunnels need a subdomain");
    }
    if (sub) {
      if (!SUBDOMAIN_RE.test(sub)) {
        throw new TunnelError("bad_request", `subdomain ${JSON.stringify(sub)} is not a valid DNS label`);
      }
      if (RESERVED_SUBDOMAINS.has(sub) || this.cfg.reservedSubdomains.includes(sub)) {
        throw new TunnelError("subdomain_forbidden", `${sub} is reserved`);
      }
      req.subdomain = sub;
    }

    if (kind === "tcp" && body.remotePort !== undefined && body.remotePort !== null) {
      const port = Number(body.remotePort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new TunnelError("bad_request", "remotePort must be a port number");
      }
      req.remotePort = port;
    }

    return req;
  }

  async open(agent: AgentSession, req: OpenTunnelRequest): Promise<Tunnel> {
    const maxTunnels = agent.token.maxTunnels ?? DEFAULT_MAX_TUNNELS;
    if (agent.tunnels.size >= maxTunnels) {
      throw new TunnelError("too_many_tunnels", `this token is limited to ${maxTunnels} tunnels`);
    }

    const tunnel: Tunnel = {
      id: `tn_${randomBytes(5).toString("hex")}`,
      kind: req.kind,
      agent,
      target: req.target,
      createdAt: Date.now(),
      openConns: 0,
      totalConns: 0,
      bytesToAgent: 0,
      bytesFromAgent: 0,
      counted: { bytesToAgent: 0, bytesFromAgent: 0, conns: 0 },
      requestedPort: req.remotePort,
      key: "",
      paused: false,
    };

    if (req.subdomain) {
      const sub = req.subdomain;
      if (!subdomainAllowed(agent.token.subdomains, sub)) {
        throw new TunnelError("subdomain_forbidden", `token ${agent.token.name} may not claim ${sub}`);
      }
      const existing = this.subdomainConflict(agent, req.kind, sub);
      if (existing) {
        // Worth writing down: the usual cause is the previous session of the
        // SAME device not yet reaped, which is exactly the window in which the
        // device is authenticated but nothing can route to it.
        health("subdomain taken", {
          subdomain: sub,
          claimedBy: agent.clientName,
          heldBy: existing.agent.clientName,
          heldById: existing.agent.id,
        });
        throw new TunnelError(
          "subdomain_taken",
          `${sub} is already served by ${existing.agent.clientName}`,
        );
      }
      tunnel.subdomain = sub;
    }

    tunnel.key = tunnelKey(tunnel);
    tunnel.paused = this.state.policy.isPaused(tunnel.key);

    if (req.kind === "http") {
      this.bySubdomain.set(req.subdomain!, tunnel);
    } else {
      const port = this.claimPort(agent, req.remotePort);
      tunnel.publicPort = port;
      this.byPort.set(port, tunnel);
      try {
        await this.bindTcp(tunnel);
      } catch (err) {
        this.byPort.delete(port);
        throw new TunnelError("port_taken", `cannot listen on ${port}: ${(err as Error).message}`);
      }
      // Binding takes a moment, in which the agent may have gone or the tunnel been paused.
      if (agent.isClosed) {
        this.byPort.delete(port);
        tunnel.listener?.close();
        throw new TunnelError("agent_gone", "the agent disconnected while the port was opening");
      }
      tunnel.paused = this.state.policy.isPaused(tunnel.key);
    }

    this.byId.set(tunnel.id, tunnel);
    agent.tunnels.set(tunnel.id, tunnel);
    log.info("tunnel opened", {
      id: tunnel.id,
      kind: tunnel.kind,
      at: this.publicAddress(tunnel),
      agent: agent.clientName,
      target: `${tunnel.target.host}:${tunnel.target.port}`,
    });
    health("tunnel opened", {
      id: tunnel.id,
      kind: tunnel.kind,
      at: this.publicAddress(tunnel),
      agentId: agent.id,
      agent: agent.clientName,
      lanIp: agent.lanIp,
    });
    return tunnel;
  }

  /**
   * One HTTP tunnel per subdomain, plus any number of TCP tunnels beside it on their own
   * ports — so `pi` can be a website and an SSH host at once. Sharing is limited to one
   * token: a name must never lead to two different owners' devices.
   */
  private subdomainConflict(
    agent: AgentSession,
    kind: Tunnel["kind"],
    subdomain: string,
  ): Tunnel | undefined {
    const http = this.bySubdomain.get(subdomain);
    if (http && (kind === "http" || http.agent.token !== agent.token)) return http;
    // byPort, not byId: a tunnel is in byPort while its listener is still binding.
    for (const tcp of this.byPort.values()) {
      if (tcp.subdomain === subdomain && tcp.agent.token !== agent.token) return tcp;
    }
    return undefined;
  }

  private claimPort(agent: AgentSession, requested?: number): number {
    const [lo, hi] = agent.token.ports ?? [this.cfg.tcpPortMin, this.cfg.tcpPortMax];
    const min = Math.max(lo, this.cfg.tcpPortMin);
    const max = Math.min(hi, this.cfg.tcpPortMax);

    if (requested !== undefined) {
      if (requested < min || requested > max) {
        throw new TunnelError(
          "port_forbidden",
          `port ${requested} is outside the allowed range ${min}-${max}`,
        );
      }
      if (this.byPort.has(requested)) {
        throw new TunnelError("port_taken", `port ${requested} is already in use`);
      }
      return requested;
    }

    const span = max - min + 1;
    for (let i = 0; i < span; i++) {
      const port = min + ((this.nextPortHint - min + i + span) % span);
      if (!this.byPort.has(port)) {
        this.nextPortHint = port + 1 > max ? min : port + 1;
        return port;
      }
    }
    throw new TunnelError("no_ports_available", `all ports in ${min}-${max} are in use`);
  }

  close(tunnel: Tunnel): void {
    if (!this.byId.delete(tunnel.id)) return;
    this.state.countTraffic(tunnel);
    // Only the HTTP tunnel owns the routing entry; a TCP tunnel may share its name.
    if (tunnel.kind === "http") this.bySubdomain.delete(tunnel.subdomain!);
    if (tunnel.publicPort !== undefined) this.byPort.delete(tunnel.publicPort);
    tunnel.agent.tunnels.delete(tunnel.id);
    tunnel.listener?.close();
    tunnel.listener = undefined;
    log.info("tunnel closed", { id: tunnel.id, at: this.publicAddress(tunnel) });
    health("tunnel closed", {
      id: tunnel.id,
      at: this.publicAddress(tunnel),
      agentId: tunnel.agent.id,
      agent: tunnel.agent.clientName,
    });
  }

  /** Applies a pause or resume to a live tunnel. The agent is not told and need not care. */
  setPaused(key: string, paused: boolean): void {
    for (const tunnel of this.byId.values()) {
      if (tunnel.key !== key) continue;
      tunnel.paused = paused;
      if (paused) tunnel.agent.endStreams(tunnel);
    }
  }

  /** Cuts outside visitors on ports that were just closed to the internet. */
  cutOutside(from: number, to: number): void {
    for (const tunnel of this.byId.values()) {
      const port = tunnel.publicPort;
      if (port !== undefined && port >= from && port <= to) tunnel.agent.endOutsideStreams(tunnel);
    }
  }

  closeAllFor(agent: AgentSession): void {
    for (const tunnel of [...agent.tunnels.values()]) this.close(tunnel);
  }

  publicUrl(tunnel: Tunnel): string {
    return `${this.cfg.publicScheme}://${tunnel.subdomain}.${this.cfg.httpDomain}`;
  }

  /** The hostname users dial for a TCP tunnel. */
  publicHost(tunnel: Tunnel): string {
    return tunnel.subdomain ? `${tunnel.subdomain}.${this.cfg.httpDomain}` : this.cfg.publicTcpHost;
  }

  /** Where a tunnel is reachable, in the form a user would type or paste. */
  publicAddress(tunnel: Tunnel): string {
    return tunnel.kind === "http"
      ? this.publicUrl(tunnel)
      : `${this.publicHost(tunnel)}:${tunnel.publicPort}`;
  }
}
