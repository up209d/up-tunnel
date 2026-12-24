import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { WebSocket } from "ws";

import type { Config } from "../src/config.js";
import { ControlPlane } from "../src/control.js";
import { FrameType, PROTOCOL_VERSION, decodeFrame, encodeControl } from "../src/protocol.js";
import { Registry } from "../src/registry.js";

const TOKEN = "test-token-0123456789";
const OTHER_TOKEN = "other-token-0123456789";

const cfg: Config = {
  controlPort: 0,
  controlHost: "127.0.0.1",
  controlPath: "/control",
  httpPort: 0,
  httpHost: "127.0.0.1",
  httpDomain: "tun.test",
  publicScheme: "http",
  publicTcpHost: "tunnel.test",
  tcpBindHost: "127.0.0.1",
  tcpPortMin: 20000,
  tcpPortMax: 20099,
  adminPort: 0,
  adminHost: "127.0.0.1",
  adminToken: null,
  streamWindow: 256 * 1024,
  wsMaxBuffered: 8 * 1024 * 1024,
  // Long enough that the server's own heartbeat never reaps anything during a test:
  // the takeover has to happen on HELLO, not on a timeout.
  heartbeatMs: 60_000,
  heartbeatMisses: 10,
  maxHttpHeadBytes: 32 * 1024,
  healthLogFile: null,
  healthLogMaxLines: 1000,
  stateDir: "",
  stateMaxBytes: 12 * 1024 * 1024,
  reservedSubdomains: [],
  tokens: [
    { token: TOKEN, name: "pc" },
    { token: OTHER_TOKEN, name: "other", subdomains: ["other", "shared"] },
  ],
};

let control: ControlPlane;
let registry: Registry;
let url: string;

before(async () => {
  // TCP tunnels are not exercised here; a binder that never touches a socket keeps the
  // test independent of free ports.
  registry = new Registry(cfg, async () => {});
  control = new ControlPlane(cfg, registry);
  await control.listen();
  const { port } = (control as unknown as { http: { address(): AddressInfo } }).http.address();
  url = `ws://127.0.0.1:${port}/control`;
});

after(async () => {
  await control.close();
});

type Agent = {
  ws: WebSocket;
  next(): Promise<{ type: number; body: Record<string, unknown> }>;
  closed: Promise<void>;
};

async function connect(name: string, token = TOKEN): Promise<Agent> {
  const ws = new WebSocket(url);
  const queue: Array<{ type: number; body: Record<string, unknown> }> = [];
  const waiters: Array<(f: { type: number; body: Record<string, unknown> }) => void> = [];
  ws.on("message", (data) => {
    const frame = decodeFrame(Buffer.from(data as Buffer));
    if (frame.kind !== "control") return;
    const f = { type: frame.type, body: frame.body };
    const w = waiters.shift();
    if (w) w(f);
    else queue.push(f);
  });
  const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const next = () =>
    new Promise<{ type: number; body: Record<string, unknown> }>((resolve) => {
      const f = queue.shift();
      if (f) resolve(f);
      else waiters.push(resolve);
    });

  ws.send(
    encodeControl(FrameType.Hello, { version: PROTOCOL_VERSION, token, name, client: "test" }),
  );
  const hello = await next();
  assert.equal(hello.type, FrameType.HelloOk);
  return { ws, next, closed };
}

async function openHttp(agent: Agent, subdomain: string) {
  agent.ws.send(
    encodeControl(FrameType.OpenTunnel, {
      reqId: "0",
      kind: "http",
      subdomain,
      target: { host: "127.0.0.1", port: 3000 },
    }),
  );
  return agent.next();
}

test("a reconnecting device replaces its stale session and gets its tunnels back", async () => {
  const stale = await connect("pc-7760");
  assert.equal((await openHttp(stale, "app")).type, FrameType.TunnelOk);

  // The old socket is still open from the server's point of view — exactly the state
  // after the device's link dropped without a reset reaching the server.
  const fresh = await connect("pc-7760");
  await stale.closed;

  const reply = await openHttp(fresh, "app");
  assert.equal(reply.type, FrameType.TunnelOk, JSON.stringify(reply.body));
  fresh.ws.close();
  await fresh.closed;
});

test("a different device on the same token is left alone", async () => {
  const first = await connect("laptop");
  assert.equal((await openHttp(first, "laptop-app")).type, FrameType.TunnelOk);

  const second = await connect("desktop");
  const reply = await openHttp(second, "laptop-app");
  assert.equal(reply.type, FrameType.Error);
  assert.equal(reply.body.code, "subdomain_taken");
  assert.equal(first.ws.readyState, WebSocket.OPEN);

  first.ws.close();
  second.ws.close();
  await Promise.all([first.closed, second.closed]);
});

async function openTcp(agent: Agent, extra: { subdomain?: string; remotePort?: number } = {}) {
  agent.ws.send(
    encodeControl(FrameType.OpenTunnel, {
      reqId: "0",
      kind: "tcp",
      target: { host: "127.0.0.1", port: 22 },
      ...extra,
    }),
  );
  return agent.next();
}

async function hangUp(...agents: Agent[]) {
  for (const a of agents) a.ws.close();
  await Promise.all(agents.map((a) => a.closed));
}

test("a tcp tunnel is advertised on its subdomain, or on the main domain without one", async () => {
  const pi = await connect("pi");
  const named = await openTcp(pi, { subdomain: "pi", remotePort: 20022 });
  assert.equal(named.type, FrameType.TunnelOk, JSON.stringify(named.body));
  assert.equal(named.body.publicHost, "pi.tun.test");
  assert.equal(named.body.publicPort, 20022);

  const plain = await openTcp(pi, { remotePort: 20023 });
  assert.equal(plain.body.publicHost, "tunnel.test");
  assert.equal(plain.body.publicPort, 20023);
  await hangUp(pi);
});

test("closing a tcp tunnel leaves the http tunnel sharing its subdomain routable", async () => {
  const pi = await connect("pi");
  assert.equal((await openHttp(pi, "pi")).type, FrameType.TunnelOk);
  const ssh = await openTcp(pi, { subdomain: "pi" });
  assert.equal(ssh.type, FrameType.TunnelOk, JSON.stringify(ssh.body));

  pi.ws.send(encodeControl(FrameType.CloseTunnel, { tunnelId: ssh.body.tunnelId }));
  // Opening anything afterwards proves the close was processed.
  await openTcp(pi);
  assert.ok(registry.lookupHttp("pi"));
  await hangUp(pi);
});

test("another token cannot share a subdomain, whichever kind came first", async () => {
  const pi = await connect("pi");
  const other = await connect("other", OTHER_TOKEN);

  assert.equal((await openTcp(pi, { subdomain: "shared" })).type, FrameType.TunnelOk);
  assert.equal((await openHttp(other, "shared")).body.code, "subdomain_taken");
  assert.equal((await openTcp(other, { subdomain: "shared" })).body.code, "subdomain_taken");

  assert.equal((await openHttp(other, "other")).type, FrameType.TunnelOk);
  assert.equal((await openTcp(pi, { subdomain: "other" })).body.code, "subdomain_taken");
  await hangUp(pi, other);
});

test("tcp subdomains obey grants, reserved names and label syntax", async () => {
  const other = await connect("other", OTHER_TOKEN);
  assert.equal((await openTcp(other, { subdomain: "pi" })).body.code, "subdomain_forbidden");
  assert.equal((await openTcp(other, { subdomain: "admin" })).body.code, "subdomain_forbidden");
  assert.equal((await openTcp(other, { subdomain: "a.b" })).body.code, "bad_request");
  await hangUp(other);
});
