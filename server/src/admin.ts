import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { MASK, SettingsError, readAlertSettings, type Alerter, type AlertSettings } from "./alerts.js";
import type { Config } from "./config.js";
import type { ControlPlane } from "./control.js";
import { cleanText, deviceKey } from "./keys.js";
import { logger } from "./log.js";
import { MAX_NOTE, samePorts, type PortRange } from "./policy.js";
import type { Registry } from "./registry.js";
import type { State } from "./state.js";
import { SERVER_SERIES } from "./stats.js";
import type { SystemMonitor } from "./system.js";
import { TokenEditError, type TokenEffects, type TokenLimits, type TokenStore } from "./tokens.js";

const log = logger("admin");

const DAY = 24 * 60 * 60_000;
const MAX_BODY = 64 * 1024;

type Json = Record<string, unknown>;

/** An answer other than 200, with a sentence the UI can show as it is. */
class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Operator API, used by the UI and by hand with curl. Binds to localhost by default.
 *
 * /healthz and /status stay as open as they always were. Everything newer exposes visitors
 * or changes something, so it needs ADMIN_TOKEN — without one, any web page open on this
 * machine could reach it.
 */
export class AdminServer {
  private readonly server: Server;

  constructor(
    private readonly cfg: Config,
    private readonly control: ControlPlane,
    private readonly registry: Registry,
    private readonly state: State,
    private readonly tokens: TokenStore,
    private readonly alerter: Alerter,
    private readonly system: SystemMonitor,
  ) {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        if (err instanceof HttpError) {
          send(res, err.status, { error: err.code, message: err.message });
          return;
        }
        log.error("admin request failed", { err: (err as Error).message });
        send(res, 500, { error: "internal", message: "The server could not do that. See its log." });
      });
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://admin");
    const path = url.pathname;

    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }
    if (this.cfg.adminToken && !sameSecret(req.headers.authorization ?? "", `Bearer ${this.cfg.adminToken}`)) {
      res.writeHead(401, { "content-type": "text/plain" }).end("unauthorized\n");
      return;
    }
    if (path === "/status") {
      send(res, 200, this.snapshot());
      return;
    }

    const read = this.reads[path];
    const action = this.actions[path];
    if (!read && !action) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
      return;
    }
    if (!this.cfg.adminToken) {
      throw new HttpError(403, "admin_token_required", "Set ADMIN_TOKEN on the server to use this.");
    }
    if (req.method !== (read ? "GET" : "POST")) {
      throw new HttpError(405, "wrong_method", `Use ${read ? "GET" : "POST"}.`);
    }
    send(res, 200, read ? read(url.searchParams) : await this.run(action!, await readJson(req)));
  }

  private async run(action: (body: Json) => Promise<Json>, body: Json): Promise<Json> {
    try {
      return await action(body);
    } catch (err) {
      if (err instanceof TokenEditError) {
        const status = { conflict: 409, invalid: 400, not_found: 404, read_only: 409, write_failed: 500 }[err.code];
        throw new HttpError(status, err.code, err.message);
      }
      if (err instanceof SettingsError) throw new HttpError(400, "invalid", err.message);
      throw err;
    }
  }

  // ---- reads ----------------------------------------------------------------

  private readonly reads: Record<string, (q: URLSearchParams) => unknown> = {
    "/overview": () => this.overview(),

    "/history": (q) =>
      this.state.stats.history(q.get("key") || SERVER_SERIES, q.get("range") === "30d" ? "30d" : "24h"),

    "/device": (q) => {
      const d = this.state.stats.device(q.get("key") ?? "");
      if (!d) throw new HttpError(404, "not_found", "The server has no record of that device.");
      return { sessions: d.sessions, serverSpans: this.state.stats.serverSpans() };
    },

    "/events": (q) => ({
      events: this.state.stats.events(count(q.get("limit"), 200, 1000), q.get("device") || undefined),
    }),

    "/visitors": (q) => ({
      enabled: this.state.settings.data.visitorLog,
      total: this.state.visitors.count,
      tunnels: this.state.visitors.tunnels(),
      ...this.state.visitors.query({
        tunnel: q.get("tunnel") || undefined,
        text: q.get("text") || undefined,
        before: q.get("before") || undefined,
        limit: count(q.get("limit"), 100, 500),
      }),
    }),

    "/tokens": () => ({
      editable: this.tokens.editable,
      pending: this.tokens.pending(),
      portRange: [this.cfg.tcpPortMin, this.cfg.tcpPortMax],
      httpDomain: this.cfg.httpDomain,
      // The secret itself never leaves the server again after it is created.
      tokens: this.tokens.entries.map((t) => ({
        name: t.name,
        subdomains: t.subdomains ?? null,
        ports: t.ports ?? null,
        maxTunnels: t.maxTunnels ?? null,
        readOnly: this.tokens.isReadOnly(t),
        devices: [...this.state.stats.devices]
          .filter(([, d]) => d.token === t.name)
          .map(([key, d]) => ({ name: d.name, online: this.state.stats.isOnline(key) })),
      })),
    }),

    "/settings": () => this.settings(),
  };

  private settings(): Json {
    const { visitorLog, alerts } = this.state.settings.data;
    return {
      visitorLog,
      alerts: { ...alerts, headers: alerts.headers.map((h) => ({ name: h.name, value: h.value ? MASK : "" })) },
      storage: { ...this.state.bytes, visits: this.state.visitors.count, problem: this.state.store.problem },
    };
  }

  private overview(): Json {
    const now = Date.now();
    const { stats, policy } = this.state;
    for (const t of this.registry.tunnels) this.state.countTraffic(t);

    const agents = new Map([...this.control.agents].map((a) => [deviceKey(a.tokenName, a.clientName), a]));
    const devices = [...stats.devices].map(([key, d]) => {
      const agent = agents.get(key);
      return {
        key, token: d.token, name: d.name,
        online: agent !== undefined,
        blocked: policy.isBlocked(d.token, d.name),
        since: agent ? (d.sessions.at(-1)?.[0] ?? agent.connectedAt) : stats.offlineSince(d),
        lastReason: d.sessions.findLast((s) => s[1] !== 0)?.[2] ?? null,
        firstSeen: d.firstSeen,
        remoteAddr: d.remoteAddr, lanIp: d.lanIp, lanPort: d.lanPort, client: d.client,
        rttMs: agent ? d.rttMs : null,
        connects: d.connects, disconnects: d.disconnects,
        reconnects: d.reconnects, restartReconnects: d.restartReconnects,
        day: stats.availability(d, DAY), week: stats.availability(d, 7 * DAY),
        bytesIn: d.bytesIn, bytesOut: d.bytesOut,
        openConns: agent?.streamCount ?? 0,
        tunnels: agent?.tunnels.size ?? 0,
        spark: stats.spark(key),
      };
    });
    // Blocked by hand before it ever connected: still listed, or it could not be unblocked.
    for (const b of policy.blocked) {
      const key = deviceKey(b.token, b.name);
      if (stats.device(key)) continue;
      devices.push({
        key, token: b.token, name: b.name, online: false, blocked: true, since: null, lastReason: null,
        firstSeen: b.at, remoteAddr: "", lanIp: null, lanPort: null, client: "", rttMs: null,
        connects: 0, disconnects: 0, reconnects: 0, restartReconnects: 0, day: null, week: null,
        bytesIn: 0, bytesOut: 0, openConns: 0, tunnels: 0, spark: [],
      });
    }

    const live = [...this.registry.tunnels];
    const liveKeys = new Set(live.map((t) => t.key));
    return {
      now,
      startedAt: stats.startedAt,
      httpDomain: this.cfg.httpDomain,
      totals: {
        bytesIn: stats.bytesIn, bytesOut: stats.bytesOut, conns: stats.conns,
        openConns: live.reduce((n, t) => n + t.openConns, 0),
      },
      tokensPending: this.tokens.pending().changed,
      storageProblem: this.state.store.problem,
      system: this.system.current,
      tcpPorts: { range: [this.cfg.tcpPortMin, this.cfg.tcpPortMax], localOnly: policy.localPorts },
      devices,
      tunnels: [
        ...live.map((t) => ({
          key: t.key, kind: t.kind, public: this.registry.publicAddress(t),
          target: `${t.target.host}:${t.target.port}`,
          token: t.agent.tokenName, device: t.agent.clientName,
          port: t.publicPort ?? null, localOnly: t.publicPort !== undefined && policy.isLocalOnly(t.publicPort),
          online: true, paused: t.paused, since: t.createdAt,
          openConns: t.openConns, totalConns: t.totalConns,
          bytesIn: t.bytesToAgent, bytesOut: t.bytesFromAgent, spark: stats.spark(t.key),
        })),
        // A paused tunnel whose device is away can still be resumed.
        ...policy.paused.filter((p) => !liveKeys.has(p.key)).map((p) => ({
          key: p.key, kind: p.kind, public: p.public, target: p.target, token: p.token, device: p.device,
          port: null, localOnly: false,
          online: false, paused: true, since: p.at,
          openConns: 0, totalConns: 0, bytesIn: 0, bytesOut: 0, spark: stats.spark(p.key),
        })),
      ],
    };
  }

  // ---- actions --------------------------------------------------------------

  private readonly actions: Record<string, (body: Json) => Promise<Json>> = {
    "/devices/reconnect": async (b) => {
      const { token, name } = deviceOf(b);
      if (!this.control.reconnect(token, name)) {
        throw new HttpError(409, "offline", `${name} is not connected.`);
      }
      this.note("reconnect", token, name);
      return { ok: true };
    },

    "/devices/block": async (b) => {
      const { token, name } = deviceOf(b);
      const saved = this.state.policy.block(token, name);
      this.control.dropBlocked(token, name);
      this.note("block", token, name);
      return { ok: true, saved: await saved };
    },

    "/devices/unblock": async (b) => {
      const { token, name } = deviceOf(b);
      const saved = this.state.policy.unblock(token, name);
      this.note("unblock", token, name);
      return { ok: true, saved: await saved };
    },

    "/tunnels/pause": async (b) => {
      const tunnel = [...this.registry.tunnels].find((t) => t.key === b.key);
      if (!tunnel) throw new HttpError(404, "not_found", "That tunnel is not connected.");
      const address = this.registry.publicAddress(tunnel);
      const { tokenName: token, clientName: device } = tunnel.agent;
      const saved = this.state.policy.pause({
        key: tunnel.key, kind: tunnel.kind, public: address,
        target: `${tunnel.target.host}:${tunnel.target.port}`, token, device,
      });
      this.registry.setPaused(tunnel.key, true);
      this.note(`pause ${address}`, token, device);
      return { ok: true, saved: await saved };
    },

    "/tunnels/resume": async (b) => {
      const paused = this.state.policy.paused.find((p) => p.key === b.key);
      if (!paused) throw new HttpError(404, "not_found", "That tunnel is not paused.");
      const saved = this.state.policy.resume(paused.key);
      this.registry.setPaused(paused.key, false);
      this.note(`resume ${paused.public}`, paused.token, paused.device);
      return { ok: true, saved: await saved };
    },

    "/ports/save": async (b) => {
      const remove = portsOf(b.remove);
      const add = portsOf(b.add);
      if (!remove.length && !add.length) throw new HttpError(400, "invalid", "Enter at least one port.");
      const [min, max] = [this.cfg.tcpPortMin, this.cfg.tcpPortMax];
      const outside = add.find((p) => p.from < min || p.to > max);
      if (outside) {
        // Accepting it would suggest protection this server cannot give.
        throw new HttpError(400, "invalid", `${portText(outside)} is not a TCP tunnel port of this server. Those are ${min} to ${max}.`);
      }
      const gone = remove.find((r) => !this.state.policy.localPorts.some((p) => samePorts(p, r)));
      if (gone) throw new HttpError(409, "conflict", `${portText(gone)} is no longer in the list. Someone else may have changed it.`);

      const saved = this.state.policy.changePorts(remove, add);
      for (const p of add) this.registry.cutOutside(p.from, p.to);
      const list = (ports: PortRange[]) => ports.map(portText).join(", ");
      this.note(
        !remove.length ? `block public access to ${list(add)}`
        : !add.length ? `allow public access to ${list(remove)}`
        : `change ports blocked from the internet: ${list(remove)} to ${list(add)}`,
      );
      return { ok: true, saved: await saved };
    },

    "/visitors/clear": async () => {
      await this.state.visitors.clear();
      this.note("clear visitor log");
      return { ok: true };
    },

    "/tokens/add": async (b) => {
      const name = text(b.name).trim();
      const { secret } = this.tokens.add(name, limitsOf(b));
      this.note("add token", name);
      return { ok: true, name, secret };
    },

    "/tokens/limits": async (b) => {
      const name = text(b.name);
      this.drop(this.tokens.setLimits(name, limitsOf(b)));
      this.note("change token limits", name);
      return { ok: true };
    },

    "/tokens/replace": async (b) => {
      const name = text(b.name);
      const { secret, effects } = this.tokens.replaceSecret(name);
      this.drop(effects);
      this.note("replace token secret", name);
      return { ok: true, name, secret };
    },

    "/tokens/revoke": async (b) => {
      const name = text(b.name);
      this.drop(this.tokens.revoke(name));
      this.note("revoke token", name);
      return { ok: true };
    },

    "/tokens/reload": async () => {
      const { diff, effects } = this.tokens.reload();
      this.drop(effects);
      this.note("reload tokens.json");
      return { ok: true, diff };
    },

    "/settings/save": async (b) => {
      const file = this.state.settings;
      const alerts = b.alerts === undefined ? file.data.alerts : readAlertSettings(b.alerts, file.data.alerts);
      const visitorLog = typeof b.visitorLog === "boolean" ? b.visitorLog : file.data.visitorLog;
      file.data = { visitorLog, alerts };
      const saved = await file.save();
      this.note("change settings");
      return { ...this.settings(), ok: true, saved };
    },

    "/settings/test": async (b) => {
      const settings: AlertSettings = readAlertSettings(b.alerts, this.state.settings.data.alerts);
      return this.alerter.test(settings);
    },
  };

  private drop(effects: TokenEffects): void {
    for (const t of effects.revoked) this.control.dropToken(t, "token_revoked");
    for (const t of effects.changed) this.control.dropToken(t, "token_changed");
  }

  private note(detail: string, token?: string, device?: string): void {
    log.info("operator action", { detail, token, device });
    this.state.stats.event({ type: "action", token, device, detail });
  }

  // ---- /status --------------------------------------------------------------

  private snapshot() {
    const now = Date.now();
    return {
      now: new Date(now).toISOString(),
      uptimeSec: Math.round(process.uptime()),
      httpDomain: this.cfg.httpDomain,
      tcpPortRange: [this.cfg.tcpPortMin, this.cfg.tcpPortMax],
      agents: [...this.control.agents].map((agent) => ({
        agentId: agent.id,
        name: agent.clientName,
        token: agent.token.name,
        client: agent.clientVersion,
        remoteAddr: agent.remoteAddr,
        // Where to reach this device on its own network, as the device reports
        // it. The answer to "my Pico is headless, what IP did DHCP give it?"
        lanIp: agent.lanIp,
        lanPort: agent.lanPort,
        connectedSec: Math.round((now - agent.connectedAt) / 1000),
        openStreams: agent.streamCount,
        tunnels: agent.tunnels.size,
      })),
      tunnels: [...this.registry.tunnels].map((t) => ({
        tunnelId: t.id,
        kind: t.kind,
        public: this.registry.publicAddress(t),
        target: `${t.target.host}:${t.target.port}`,
        agent: t.agent.clientName,
        ageSec: Math.round((now - t.createdAt) / 1000),
        openConns: t.openConns,
        totalConns: t.totalConns,
        bytesToAgent: t.bytesToAgent,
        bytesFromAgent: t.bytesFromAgent,
        paused: t.paused,
      })),
    };
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.cfg.adminPort, this.cfg.adminHost, () => {
        log.info("admin api listening", {
          addr: `${this.cfg.adminHost}:${this.cfg.adminPort}`,
          auth: this.cfg.adminToken ? "bearer" : "none",
        });
        resolve();
      });
    });
  }

  get port(): number {
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : 0;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      // The UI keeps its connection open between polls.
      this.server.closeAllConnections();
    });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res
    .writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(body, null, 2) + "\n");
}

function sameSecret(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "too_large", "The request is too large.");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Json;
  } catch {
    /* reported below */
  }
  throw new HttpError(400, "bad_json", "The request body must be a JSON object.");
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value) throw new HttpError(400, "invalid", "A name is missing.");
  return value;
}

function deviceOf(b: Json): { token: string; name: string } {
  return { token: text(b.token), name: text(b.name) };
}

function portsOf(value: unknown): Array<PortRange & { note?: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200) throw new HttpError(400, "invalid", "Ports must be a list of at most 200 entries.");
  return value.map((p) => {
    const from = p?.from;
    const to = p?.to ?? from;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from > to) {
      throw new HttpError(400, "invalid", "Each entry needs a port, or a first and last port.");
    }
    return { from, to, note: cleanText(p.note, MAX_NOTE) || undefined };
  });
}

const portText = (p: PortRange) => (p.from === p.to ? `${p.from}` : `${p.from}-${p.to}`);

function limitsOf(b: Json): TokenLimits {
  return {
    subdomains: (b.subdomains as string[] | null) ?? undefined,
    ports: (b.ports as [number, number] | null) ?? undefined,
    maxTunnels: (b.maxTunnels as number | null) ?? undefined,
  };
}

function count(raw: string | null, fallback: number, max: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}
