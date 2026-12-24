import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

import type { TunnelSpec } from "../src/config.js";
import { setLevel } from "../src/log.js";
import { FrameType, decodeFrame } from "../src/protocol.js";
import { ClientStream } from "../src/stream.js";

setLevel("error");

let dials = 0;
let received = "";
const app = createServer((s) => {
  dials += 1;
  s.on("data", (d) => {
    received += d.toString();
    s.end("app-reply");
  });
});
let spec: TunnelSpec;

before(async () => {
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  spec = {
    name: "app",
    kind: "http",
    subdomain: "app",
    targetHost: "127.0.0.1",
    targetPort: (app.address() as AddressInfo).port,
    requireHeader: { name: "x-tunnel-key", value: "s3cret" },
  };
});
after(() => app.close());
beforeEach(() => {
  dials = 0;
  received = "";
});

function open(over: Partial<TunnelSpec> = {}, base: TunnelSpec = spec) {
  let sent = "";
  let acked = 0;
  let eof = false;
  let finished = false;
  const stream = new ClientStream(
    1,
    { ...base, ...over },
    {
      send(buf) {
        const f = decodeFrame(buf);
        if (f.kind !== "stream") return;
        if (f.type === FrameType.StreamData) sent += f.payload.toString();
        if (f.type === FrameType.StreamAck) acked += f.payload.readUInt32BE(0);
        if (f.type === FrameType.StreamEof) eof = true;
      },
      onStreamFinished: () => (finished = true),
    },
    65536,
  );
  stream.open();
  return { stream, state: () => ({ sent, acked, eof, finished }) };
}

const settle = () => new Promise((r) => setTimeout(r, 100));

test("a request without the header gets a 401 and the app is never dialled", async () => {
  const { stream, state } = open();
  const head = Buffer.from("POST / HTTP/1.1\r\nHost: a\r\n\r\n");
  stream.onData(head);
  // The rest of an upload is discarded but still acked, or the sender would stall.
  stream.onData(Buffer.from("X-Tunnel-Key: s3cret\r\n\r\n"));
  await settle();
  assert.match(state().sent, /^HTTP\/1\.1 401 /);
  assert.equal(state().eof, true);
  assert.equal(state().acked, head.length + 24);
  assert.equal(dials, 0);
  assert.equal(state().finished, false);
  stream.onEof();
  assert.equal(state().finished, true);
});

test("the right header passes through whole, even split across frames", async () => {
  const { stream, state } = open();
  const req = "POST / HTTP/1.1\r\nHost: a\r\nX-Tunnel-Key: s3cret\r\n\r\nbody";
  stream.onData(Buffer.from(req.slice(0, 40)));
  await settle();
  assert.equal(dials, 0);
  stream.onData(Buffer.from(req.slice(40)));
  await settle();
  assert.equal(received, req);
  assert.equal(state().sent, "app-reply");
});

test("it works together with rewriteHost", async () => {
  const { stream } = open({ rewriteHost: true });
  stream.onData(Buffer.from("GET / HTTP/1.1\r\nHost: a\r\nX-Tunnel-Key: s3cret\r\n\r\n"));
  await settle();
  assert.match(received, /Host: 127\.0\.0\.1:\d+\r\n/);
});

test("an oversized or unfinished head is refused", async () => {
  const big = open();
  big.stream.onData(Buffer.alloc(33 * 1024, "a"));
  assert.match(big.state().sent, /^HTTP\/1\.1 401 /);

  const cut = open();
  cut.stream.onData(Buffer.from("GET / HTTP/1.1\r\nX-Tunnel-Key: s3cret\r\n"));
  cut.stream.onEof();
  assert.match(cut.state().sent, /^HTTP\/1\.1 401 /);
  assert.equal(cut.state().finished, true);
  await settle();
  assert.equal(dials, 0);
});

test("with a header and a cookie configured, either one is enough", async () => {
  const over = { requireCookie: { name: "tunnel_key", value: "c00kie" } };
  for (const line of ["X-Tunnel-Key: s3cret", "Cookie: tunnel_key=c00kie"]) {
    const { stream, state } = open(over);
    stream.onData(Buffer.from(`GET / HTTP/1.1\r\n${line}\r\n\r\n`));
    await settle();
    assert.equal(state().sent, "app-reply", line);
  }
  dials = 0;
  // The two secrets aren't interchangeable.
  const { stream, state } = open(over);
  stream.onData(Buffer.from("GET / HTTP/1.1\r\nCookie: tunnel_key=s3cret\r\n\r\n"));
  await settle();
  assert.match(state().sent, /^HTTP\/1\.1 401 /);
  assert.equal(dials, 0);
});

test("a cookie on its own also guards the tunnel", async () => {
  const { requireHeader: _unused, ...open_ } = spec;
  const { stream, state } = open({ requireCookie: { name: "tunnel_key", value: "c00kie" } }, open_);
  stream.onData(Buffer.from("GET / HTTP/1.1\r\nHost: a\r\n\r\n"));
  await settle();
  assert.match(state().sent, /^HTTP\/1\.1 401 /);
  assert.equal(dials, 0);
});
