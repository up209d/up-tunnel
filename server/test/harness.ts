import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WebSocket } from "ws";

import { AdminServer } from "../src/admin.js";
import { Alerter } from "../src/alerts.js";
import type { Config } from "../src/config.js";
import { ControlPlane } from "../src/control.js";
import { HttpFrontend } from "../src/http-frontend.js";
import {
  FrameType, PROTOCOL_VERSION, decodeFrame, encodeControl, encodeStreamData, encodeStreamOnly,
} from "../src/protocol.js";
import { Registry } from "../src/registry.js";
import { State } from "../src/state.js";
import { SystemMonitor } from "../src/system.js";
import { TcpFrontend } from "../src/tcp-frontend.js";
import { TokenStore } from "../src/tokens.js";

export const PI = "pi-secret-0123456789";
export const LAPTOP = "laptop-secret-0123456789";
export const ADMIN = "admin-secret";

export function tempDir(): { dir: string; tokensFile: string; clean(): void } {
  const dir = mkdtempSync(join(tmpdir(), "uptunnel-test-"));
  const tokensFile = join(dir, "tokens.json");
  writeFileSync(
    tokensFile,
    JSON.stringify({
      _comment: "keep me",
      tokens: [
        { name: "pi", token: PI, note: "unknown field" },
        { name: "laptop", token: LAPTOP, subdomains: ["lap", "lap-*"] },
      ],
    }),
  );
  return { dir, tokensFile, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

const portOf = (o: unknown, field: string) =>
  ((o as Record<string, { address(): AddressInfo }>)[field]!.address()).port;

export async function startServer(tmp: { dir: string; tokensFile: string }, over: Partial<Config> = {}) {
  const tokens = new TokenStore(tmp.tokensFile, null);
  const cfg: Config = {
    controlPort: 0, controlHost: "127.0.0.1", controlPath: "/control",
    httpPort: 0, httpHost: "127.0.0.1", httpDomain: "tun.test", publicScheme: "http",
    publicTcpHost: "tunnel.test", tcpBindHost: "127.0.0.1", tcpPortMin: 28700, tcpPortMax: 28799,
    adminPort: 0, adminHost: "127.0.0.1", adminToken: ADMIN,
    streamWindow: 256 * 1024, wsMaxBuffered: 8 * 1024 * 1024, heartbeatMs: 60_000, heartbeatMisses: 10,
    maxHttpHeadBytes: 32 * 1024, healthLogFile: null, healthLogMaxLines: 1000,
    stateDir: join(tmp.dir, "state"), stateMaxBytes: 12 * 1024 * 1024, reservedSubdomains: ["panel"],
    tokens: tokens.entries,
    ...over,
  };
  const state = await State.open(cfg.stateDir, cfg.stateMaxBytes);
  const tcp = new TcpFrontend(cfg, state.policy);
  const registry = new Registry(cfg, (t) => tcp.bind(t), state);
  const control = new ControlPlane(cfg, registry, state);
  const http = new HttpFrontend(cfg, registry);
  const alerter = new Alerter(state, cfg.tokens, [10, 10, 10]);
  const admin = new AdminServer(cfg, control, registry, state, tokens, alerter, new SystemMonitor(tmp.dir));
  await control.listen();
  await http.listen();
  await admin.listen();

  const api = async (path: string, body?: unknown, auth = `Bearer ${ADMIN}`) => {
    const res = await fetch(`http://127.0.0.1:${admin.port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: auth },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch { /* plain text */ }
    return { status: res.status, data };
  };

  return {
    cfg, state, registry, control, alerter, tokens, api,
    controlUrl: `ws://127.0.0.1:${portOf(control, "http")}/control`,
    httpPort: portOf(http, "server"),
    async stop() {
      control.dismissAll();
      await state.close();
      await Promise.all([control.close(), http.close(), admin.close()]);
    },
  };
}

export type TestServer = Awaited<ReturnType<typeof startServer>>;

/** An agent that answers every stream with `reply`, or leaves it open when that is null. */
export async function agent(server: TestServer, name: string, token = PI, reply: string | null = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi") {
  const ws = new WebSocket(server.controlUrl);
  const queue: any[] = [];
  const waiters: Array<(f: any) => void> = [];
  ws.on("message", (data) => {
    const f = decodeFrame(Buffer.from(data as Buffer)) as any;
    if (f.kind !== "control") {
      if (f.type === FrameType.StreamOpen && reply !== null) {
        ws.send(encodeStreamData(f.streamId, Buffer.from(reply)));
        ws.send(encodeStreamOnly(FrameType.StreamEof, f.streamId));
      }
      return;
    }
    const w = waiters.shift();
    if (w) w(f);
    else queue.push(f);
  });
  const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const next = () => new Promise<any>((r) => (queue.length ? r(queue.shift()) : waiters.push(r)));
  ws.send(encodeControl(FrameType.Hello, { version: PROTOCOL_VERSION, token, name, client: "test/1" }));
  const hello = await next();
  return {
    ws, next, closed, hello,
    ok: hello.type === FrameType.HelloOk,
    async open(body: Record<string, unknown>) {
      ws.send(encodeControl(FrameType.OpenTunnel, { reqId: "0", target: { host: "127.0.0.1", port: 3000 }, ...body }));
      return next();
    },
    async stop() {
      ws.close(1000, "client_shutdown");
      await closed;
      await settle();
    },
  };
}

export const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));

/** Raw request, so the Host header can be anything. Resolves with everything received. */
export function request(port: number, head: string): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    const s = tcpConnect(port, "127.0.0.1", () => s.write(head));
    s.on("data", (d) => (out += d));
    s.on("error", () => {});
    s.on("close", () => resolve(out));
  });
}

export const get = (server: TestServer, sub: string, path = "/", extra = "") =>
  request(server.httpPort, `GET ${path} HTTP/1.1\r\nHost: ${sub}.tun.test\r\n${extra}\r\n`);
