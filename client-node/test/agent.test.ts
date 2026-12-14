import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { WebSocketServer } from "ws";

import { Agent, TUNNEL_RETRY_MIN_MS } from "../src/agent.js";
import { DEFAULT_STALL_TIMEOUT_MS, stallTimeoutFromEnv, type TunnelSpec } from "../src/config.js";
import { setLevel } from "../src/log.js";
import { FrameType, decodeFrame, encodeControl } from "../src/protocol.js";

setLevel("error");

const APP: TunnelSpec = { name: "app", kind: "http", subdomain: "app", targetHost: "127.0.0.1", targetPort: 3000 };

/** A server that completes HELLO and answers OPEN_TUNNEL however the test says. */
async function fakeServer(onOpen: (reqId: unknown) => Buffer | null) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  wss.on("connection", (ws) => {
    ws.on("message", (data) => {
      const frame = decodeFrame(Buffer.from(data as Buffer));
      if (frame.kind !== "control") return;
      if (frame.type === FrameType.Hello) {
        ws.send(encodeControl(FrameType.HelloOk, { agentId: "ag_test", streamWindow: 65536 }));
      } else if (frame.type === FrameType.OpenTunnel) {
        const reply = onOpen(frame.body.reqId);
        if (reply) ws.send(reply);
      }
    });
  });
  const { port } = wss.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the stall check gives up when tunnels never come up", async () => {
  // Accepts the session but never answers OPEN_TUNNEL: connected, nothing routable.
  const server = await fakeServer(() => null);
  let stalledAfter = -1;
  const agent = new Agent({
    server: server.url,
    token: "t",
    name: "pc",
    insecure: false,
    pingIntervalMs: 0,
    tunnels: [APP],
    stallTimeoutMs: 1_000,
    onStall: (ms) => {
      stalledAfter = ms;
    },
  });
  const running = agent.runForever();

  await sleep(2_500);
  assert.ok(stalledAfter >= 1_000, `onStall fired after ${stalledAfter}ms`);

  agent.stop();
  await running;
  await server.close();
});

test("a tunnel refused for good does not count as a stall", async () => {
  // Restarting can't change a "forbidden" answer, so it must not trigger a restart loop.
  const server = await fakeServer((reqId) =>
    encodeControl(FrameType.Error, { reqId, code: "subdomain_forbidden", message: "not yours" }),
  );
  let stalled = false;
  const agent = new Agent({
    server: server.url,
    token: "t",
    name: "pc",
    insecure: false,
    pingIntervalMs: 0,
    tunnels: [APP],
    stallTimeoutMs: 1_000,
    onStall: () => {
      stalled = true;
    },
  });
  const running = agent.runForever();

  await sleep(2_500);
  assert.equal(stalled, false);

  agent.stop();
  await running;
  await server.close();
});

test("the stall check defaults on only under a supervisor", () => {
  assert.equal(stallTimeoutFromEnv({}), 0);
  assert.equal(stallTimeoutFromEnv({ pm_id: "0" }), DEFAULT_STALL_TIMEOUT_MS);
  assert.equal(stallTimeoutFromEnv({ INVOCATION_ID: "abc" }), DEFAULT_STALL_TIMEOUT_MS);
  assert.equal(stallTimeoutFromEnv({ pm_id: "0", UPTUNNEL_STALL_TIMEOUT: "0" }), 0);
  assert.equal(stallTimeoutFromEnv({ UPTUNNEL_STALL_TIMEOUT: "90" }), 90_000);
});

test("a tunnel refused as taken is requested again instead of left dead", async () => {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  const { port } = wss.address() as AddressInfo;

  const opens: number[] = [];
  const registered = new Promise<void>((resolve) => {
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const frame = decodeFrame(Buffer.from(data as Buffer));
        if (frame.kind !== "control") return;
        if (frame.type === FrameType.Hello) {
          ws.send(encodeControl(FrameType.HelloOk, { agentId: "ag_test", streamWindow: 65536 }));
          return;
        }
        if (frame.type !== FrameType.OpenTunnel) return;
        opens.push(Date.now());
        const reqId = frame.body.reqId;
        if (opens.length === 1) {
          // What the server says while the device's previous session still holds the name.
          ws.send(
            encodeControl(FrameType.Error, {
              reqId,
              code: "subdomain_taken",
              message: "app is already served by pc",
            }),
          );
          return;
        }
        ws.send(
          encodeControl(FrameType.TunnelOk, {
            reqId,
            tunnelId: "tn_test",
            kind: "http",
            publicUrl: "http://app.tun.test",
          }),
        );
        resolve();
      });
    });
  });

  const agent = new Agent({
    server: `ws://127.0.0.1:${port}`,
    token: "t",
    name: "pc",
    insecure: false,
    pingIntervalMs: 0,
    tunnels: [{ name: "app", kind: "http", subdomain: "app", targetHost: "127.0.0.1", targetPort: 3000 }],
  });
  const running = agent.runForever();

  await registered;
  assert.equal(opens.length, 2);
  // Retried on its own schedule, not in a tight loop.
  assert.ok(opens[1]! - opens[0]! >= TUNNEL_RETRY_MIN_MS * 0.9, `retried after ${opens[1]! - opens[0]!}ms`);

  agent.stop();
  await running;
  await new Promise<void>((resolve) => wss.close(() => resolve()));
});
