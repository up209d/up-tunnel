import type { Server as NetServer } from "node:net";

import type { AgentSession } from "./agent.js";

export type TunnelKind = "http" | "tcp";

export interface Tunnel {
  id: string;
  kind: TunnelKind;
  agent: AgentSession;
  /**
   * The label in `<subdomain>.<httpDomain>`. Always set for kind === "http", where it
   * routes. Optional for kind === "tcp", where it only names the host users dial: raw
   * TCP carries no hostname, so the port alone picks the tunnel.
   */
  subdomain?: string;
  /** Set for kind === "tcp": the public port the server listens on. */
  publicPort?: number;
  /** Where the *agent* will connect locally. Informational on the server. */
  target: { host: string; port: number };
  createdAt: number;
  /** Public listener for kind === "tcp", owned by the TCP frontend. */
  listener?: NetServer;
  openConns: number;
  totalConns: number;
  bytesToAgent: number;
  bytesFromAgent: number;
}

export interface OpenTunnelRequest {
  reqId?: string;
  kind: TunnelKind;
  subdomain?: string;
  remotePort?: number;
  target: { host: string; port: number };
}

export class TunnelError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
