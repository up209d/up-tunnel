import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readAlertSettings, defaultSettings, MASK } from "../src/alerts.js";
import { deviceKey } from "../src/keys.js";
import { FrameType } from "../src/protocol.js";
import { State } from "../src/state.js";
import { SystemMonitor, parseNetDev } from "../src/system.js";
import { LAPTOP, PI, agent, get, request, settle, startServer, tempDir, type TestServer } from "./harness.js";

async function withServer(fn: (s: TestServer, tmp: ReturnType<typeof tempDir>) => Promise<void>, over = {}) {
  const tmp = tempDir();
  const server = await startServer(tmp, over);
  try {
    await fn(server, tmp);
  } finally {
    await server.stop();
    tmp.clean();
  }
}

const deviceOf = async (s: TestServer, name: string) =>
  (await s.api("/overview")).data.devices.find((d: any) => d.name === name);

test("connects, disconnects and reconnects are counted, with the reason", () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4");
    let d = await deviceOf(s, "pi4");
    assert.deepEqual([d.online, d.connects, d.disconnects, d.reconnects], [true, 1, 0, 0]);

    await a.stop();
    d = await deviceOf(s, "pi4");
    assert.deepEqual([d.online, d.disconnects, d.lastReason], [false, 1, "agent_stopped"]);

    const b = await agent(s, "pi4");
    d = await deviceOf(s, "pi4");
    assert.deepEqual([d.online, d.connects, d.reconnects], [true, 2, 1]);
    b.ws.terminate();
    await b.closed;
    await settle();
    assert.equal((await deviceOf(s, "pi4")).lastReason, "connection_lost");
  }));

test("a session replaced by the same device ends once and leaves it online", () =>
  withServer(async (s) => {
    const stale = await agent(s, "pi4");
    const fresh = await agent(s, "pi4");
    await stale.closed;
    await settle();
    const d = await deviceOf(s, "pi4");
    assert.deepEqual([d.online, d.connects, d.disconnects, d.reconnects, d.lastReason], [true, 2, 1, 1, "replaced"]);
    await fresh.stop();
    assert.equal((await deviceOf(s, "pi4")).disconnects, 2);
  }));

test("history survives a restart, which is not blamed on the device", async () => {
  const tmp = tempDir();
  try {
    let s = await startServer(tmp);
    const a = await agent(s, "pi4");
    await a.open({ kind: "http", subdomain: "app" });
    await get(s, "app", "/hello?secret=1", "User-Agent: test\r\nX-Real-IP: 203.0.113.9\r\n");
    await settle();
    await s.stop();
    assert.equal(await a.closed, 1001);

    s = await startServer(tmp);
    let d = await deviceOf(s, "pi4");
    assert.deepEqual([d.online, d.connects, d.disconnects, d.lastReason], [false, 1, 0, "server_stopped"]);
    assert.ok(d.bytesOut > 0);
    assert.equal((await s.api("/visitors")).data.visits.length, 1);
    assert.ok((await s.api("/history?range=30d")).data.points.length === 1);

    await agent(s, "pi4");
    d = await deviceOf(s, "pi4");
    assert.deepEqual([d.reconnects, d.restartReconnects], [0, 1]);
    await s.stop();
  } finally {
    tmp.clean();
  }
});

test("a crash without a clean shutdown closes the open session at the last save", async () => {
  const tmp = tempDir();
  try {
    const first = await startServer(tmp);
    await agent(first, "pi4");
    await first.state.save(); // then never closed, as in a crash
    const second = await startServer(tmp);
    const d = await deviceOf(second, "pi4");
    assert.equal(d.online, false);
    assert.equal(d.lastReason, "server_stopped");
    await second.stop();
    await first.stop();
  } finally {
    tmp.clean();
  }
});

test("availability ignores time the server was down", async () => {
  const state = State.memory();
  const now = Date.now();
  const min = 60_000;
  (state.stats as any).uptimeFile.data.spans = [[now - 100 * min, now - 60 * min], [now - 40 * min, now]];
  const d = {
    sessions: [[now - 100 * min, now - 60 * min, "server_stopped"], [now - 20 * min, 0, ""]],
  } as any;
  // Up for 40 + 40 minutes, online for 40 + 20 of them.
  assert.ok(Math.abs(state.stats.availability(d, 24 * 60 * min)! - 0.75) < 0.001);
});

test("visitors are recorded without the query string, and traffic adds up", () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4");
    await a.open({ kind: "http", subdomain: "app" });
    const tcp = await a.open({ kind: "tcp", remotePort: 28710 });
    assert.equal(tcp.body.publicPort, 28710);

    const reply = await get(s, "app", "/login?token=hunter2", "User-Agent: Mozilla/5.0\r\nX-Real-IP: 203.0.113.9\r\n");
    assert.match(reply, /200 OK/);
    await request(28710, "ping");
    await settle();

    const { visits, tunnels } = (await s.api("/visitors")).data;
    const [ssh, web] = visits;
    assert.deepEqual([web.ip, web.method, web.path, web.userAgent], ["203.0.113.9", "GET", "/login", "Mozilla/5.0"]);
    assert.equal(web.bytesOut, reply.length);
    assert.deepEqual([ssh.ip, ssh.method, ssh.bytesIn], ["127.0.0.1", "", 4]);
    assert.equal(tunnels.length, 2);

    const { totals, tunnels: live } = (await s.api("/overview")).data;
    assert.equal(totals.conns, 2);
    assert.equal(totals.bytesOut, live.reduce((n: number, t: any) => n + t.bytesOut, 0));
    const day = (await s.api("/history")).data.points;
    assert.equal(day.reduce((n: number, p: number[]) => n + p[2]!, 0), totals.bytesOut);

    assert.equal((await s.api("/visitors?text=203.0.113")).data.visits.length, 1);
    await s.api("/settings/save", { visitorLog: false });
    await get(s, "app");
    await settle();
    assert.equal((await s.api("/visitors")).data.total, 2);
    await s.api("/visitors/clear", {});
    assert.equal((await s.api("/visitors")).data.total, 0);
  }));

test("visitor pages follow on without gaps or repeats", async () => {
  const state = State.memory();
  for (let i = 0; i < 5000; i++) {
    state.visitors.add({ tunnel: "t", ip: "203.0.113.1", method: "GET", path: `/${i}`, userAgent: "x".repeat(100), durationMs: 1, bytesIn: 1, bytesOut: 1 });
  }
  const seen: string[] = [];
  let before: string | undefined;
  do {
    const page = state.visitors.query({ limit: 333, before });
    seen.push(...page.visits.map((v) => v.path));
    before = page.next ?? undefined;
  } while (before);
  assert.deepEqual(seen, Array.from({ length: 5000 }, (_, i) => `/${4999 - i}`));
});

test("a flood stays under the storage limit", async () => {
  const tmp = tempDir();
  try {
    const max = 3 * 1024 * 1024;
    const dir = join(tmp.dir, "state");
    const state = await State.open(dir, max);
    for (let i = 0; i < 40_000; i++) {
      state.visitors.add({ tunnel: "https://app.tun.test", ip: "203.0.113.1", method: "GET", path: `/${"p".repeat(200)}`, userAgent: "u".repeat(200), durationMs: 1, bytesIn: 1, bytesOut: 1 });
      if (i % 5000 === 0) await state.save();
    }
    for (let i = 0; i < 3000; i++) {
      const name = `device-${i}`;
      state.stats.connected({ token: "pi", name, remoteAddr: "203.0.113.1", lanIp: null, lanPort: null, client: "c" });
      state.stats.traffic(deviceKey("pi", name), `tunnel-${i}`, 10, 10, 1);
      state.stats.disconnected("pi", name, "connection_lost");
      state.stats.event({ type: "rejected", detail: `203.0.113.${i}` }, true);
    }
    // A month of hourly traffic on hundreds of tunnels.
    const hours = (state.stats as any).hoursFile.data.series;
    const now = Math.floor(Date.now() / 3_600_000);
    for (let i = 0; i < 300; i++) hours[`old-${i}`] = Array.from({ length: 700 }, (_, h) => [now - 700 + h, 123456, 1234567, 12]);
    await state.close();
    const used = readdirSync(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
    assert.ok(used <= max, `${used} > ${max}`);
    assert.ok(used > max / 2, "kept suspiciously little");
    assert.equal(state.stats.events(1000).filter((e) => e.type === "rejected").length, 100);
    assert.equal([...state.stats.devices].length, 500);

    const again = await State.open(dir, max);
    assert.equal(again.visitors.count, state.visitors.count);
  } finally {
    tmp.clean();
  }
});

test("a blocked device is dropped, stays out across a restart, and can return", async () => {
  const tmp = tempDir();
  try {
    let s = await startServer(tmp);
    const a = await agent(s, "pi4");
    const sibling = await agent(s, "pi5");
    const res = await s.api("/devices/block", { token: "pi", name: "pi4" });
    assert.deepEqual(res.data, { ok: true, saved: true });
    // 4001 would make agents exit for good.
    assert.equal(await a.closed, 4003);
    assert.equal(sibling.ws.readyState, 1);
    await s.stop();

    s = await startServer(tmp);
    const refused = await agent(s, "pi4");
    assert.equal(refused.ok, false);
    assert.equal(refused.hello.body.code, "blocked");
    assert.equal((await deviceOf(s, "pi4")).blocked, true);
    assert.equal((await agent(s, "pi5")).ok, true);

    await s.api("/devices/unblock", { token: "pi", name: "pi4" });
    assert.equal((await agent(s, "pi4")).ok, true);
    await s.stop();
  } finally {
    tmp.clean();
  }
});

test("reconnect drops the session with a code agents retry on", () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4");
    assert.equal((await s.api("/devices/reconnect", { token: "pi", name: "pi4" })).status, 200);
    assert.equal(await a.closed, 4004);
    assert.equal((await deviceOf(s, "pi4")).lastReason, "reconnect_requested");
    const again = await s.api("/devices/reconnect", { token: "pi", name: "pi4" });
    assert.equal(again.status, 409);
  }));

test("pausing cuts live connections, refuses new ones and outlives the session", () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4", PI, null); // never answers, so streams stay open
    await a.open({ kind: "http", subdomain: "app" });
    await a.open({ kind: "http", subdomain: "other" });
    await a.open({ kind: "tcp", remotePort: 28720 });

    const web = get(s, "app");
    const other = get(s, "other");
    const raw = request(28720, "hello");
    await settle();
    const tunnels = (await s.api("/overview")).data.tunnels;
    const [app, , tcp] = tunnels;
    assert.equal(app.openConns, 1);
    await s.api("/tunnels/pause", { key: app.key });
    await s.api("/tunnels/pause", { key: tcp.key });
    assert.equal(await web, "");
    assert.equal(await raw, "");
    assert.match(await get(s, "app"), /^HTTP\/1.1 503 /);
    assert.equal(await request(28720, "hello"), "");
    assert.equal((await s.api("/overview")).data.tunnels[1].openConns, 1, "the other tunnel keeps its connection");

    await a.stop();
    await other;
    const away = (await s.api("/overview")).data.tunnels;
    assert.deepEqual(away.map((t: any) => [t.online, t.paused]), [[false, true], [false, true]]);

    const b = await agent(s, "pi4");
    assert.equal((await b.open({ kind: "http", subdomain: "app" })).type, FrameType.TunnelOk, "the agent sees nothing unusual");
    assert.match(await get(s, "app"), /^HTTP\/1.1 503 /);
    await s.api("/tunnels/resume", { key: app.key });
    assert.match(await get(s, "app"), /^HTTP\/1.1 200 /);
  }));

// Dialling loopback from the machine's network address looks like a visitor from elsewhere:
// the two ends differ and the far one is not loopback.
const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
const fromOutside = (port: number) =>
  new Promise<{ out: string; code?: string }>((resolve) => {
    let out = "", code: string | undefined;
    const c = connect({ port, host: "127.0.0.1", localAddress: lan }, () => c.write("hello"));
    c.on("data", (d) => (out += d));
    c.on("error", (e: NodeJS.ErrnoException) => (code = e.code));
    c.on("close", () => resolve({ out, code }));
  });

test("a port blocked from the internet still answers this machine", { skip: !lan }, () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4");
    await a.open({ kind: "tcp", remotePort: 28730 });
    await a.open({ kind: "tcp", remotePort: 28731 });
    assert.match((await fromOutside(28730)).out, /200 OK/);

    assert.equal((await s.api("/ports/save", { add: [{ from: 28730 }] })).data.saved, true);
    assert.deepEqual(await fromOutside(28730), { out: "", code: "ECONNRESET" });
    assert.match(await request(28730, "hello"), /200 OK/, "local programs still get through");
    assert.match((await fromOutside(28731)).out, /200 OK/, "other ports stay public");

    const { data } = await s.api("/overview");
    assert.deepEqual(data.tunnels.map((t: any) => [t.port, t.localOnly]), [[28730, true], [28731, false]]);
    assert.deepEqual(data.tcpPorts.localOnly.map((p: any) => [p.from, p.to]), [[28730, 28730]]);

    await s.api("/ports/save", { remove: [{ from: 28730 }] });
    assert.match((await fromOutside(28730)).out, /200 OK/);
  }));

test("blocking a port cuts outside connections at once and leaves local ones", { skip: !lan }, () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4", PI, null);
    await a.open({ kind: "tcp", remotePort: 28732 });
    const outside = fromOutside(28732);
    let localDone = false;
    const local = request(28732, "hello").then(() => (localDone = true));
    await settle();
    await s.api("/ports/save", { add: [{ from: 28730, to: 28739 }] });
    await outside;
    await settle();
    assert.equal(localDone, false);
    assert.equal((await s.api("/overview")).data.tunnels[0].openConns, 1);
    await a.stop();
    await local;
  }));

test("blocked ports survive a restart, before any tunnel uses them", { skip: !lan }, async () => {
  const tmp = tempDir();
  try {
    let s = await startServer(tmp);
    await s.api("/ports/save", { add: [{ from: 28740, to: 28745 }] });
    await s.stop();
    s = await startServer(tmp);
    const a = await agent(s, "pi4");
    await a.open({ kind: "tcp", remotePort: 28743 });
    assert.equal((await fromOutside(28743)).out, "");
    await s.stop();
  } finally {
    tmp.clean();
  }
});

test("a state file from before ports could be blocked still loads", async () => {
  const tmp = tempDir();
  try {
    mkdirSync(join(tmp.dir, "state"));
    const file = join(tmp.dir, "state", "policy.json");
    writeFileSync(file, JSON.stringify({ blocked: [{ token: "pi", name: "old", at: 1 }], paused: [] }));
    const s = await startServer(tmp);
    assert.deepEqual((await s.api("/overview")).data.tcpPorts.localOnly, []);
    await s.api("/ports/save", { add: [{ from: 28701 }] });
    assert.equal(JSON.parse(readFileSync(file, "utf8")).blocked.length, 1);
    await s.stop();
    writeFileSync(file, JSON.stringify({ blocked: [], paused: [], localPorts: "28701" }));
    await assert.rejects(startServer(tmp), /policy\.json cannot be read/);
  } finally {
    tmp.clean();
  }
});

test("ports are added, joined, edited and removed as a list, in one step", () =>
  withServer(async (s) => {
    const save = async (body: unknown) => (await s.api("/ports/save", body)).status;
    const list = async () =>
      (await s.api("/overview")).data.tcpPorts.localOnly.map((p: any) => [p.from, p.to, p.note]);

    await save({ add: [{ from: 28720, to: 28725, note: " range\u0000 " }, { from: 28705 }, { from: 28701, note: "db" }] });
    assert.deepEqual(await list(), [[28701, 28701, "db"], [28705, 28705, undefined], [28720, 28725, "range"]]);

    await save({ add: [{ from: 28724, to: 28730 }, { from: 28701 }] });
    assert.deepEqual(await list(), [[28701, 28701, "db"], [28705, 28705, undefined], [28720, 28730, "range"]], "overlaps join and keep the note");

    const since = (await s.api("/overview")).data.tcpPorts.localOnly[2].at;
    await save({ remove: [{ from: 28720, to: 28730 }], add: [{ from: 28720, to: 28722, note: "" }, { from: 28729 }] });
    assert.deepEqual((await list()).slice(2), [[28720, 28722, undefined], [28729, 28729, undefined]], "an edit can split, and clear the note");
    assert.equal((await s.api("/overview")).data.tcpPorts.localOnly[2].at, since);

    const before = await list();
    assert.equal(await save({ remove: [{ from: 28701 }, { from: 28702 }] }), 409);
    for (const bad of [{}, { add: [] }, { add: "28701" }, { add: [null] }, { add: [{ from: "28701" }] }, { add: [{ from: 28705, to: 28701 }] },
      { add: [{ from: 1.5 }] }, { add: [{ from: 28710 }, { from: 22 }] }, { add: [{ from: 28790, to: 28800 }] }]) {
      assert.equal(await save(bad), 400, JSON.stringify(bad));
    }
    assert.deepEqual(await list(), before, "a refused change changes nothing");
    await save({ remove: before.map(([from, to]: number[]) => ({ from, to })) });
    assert.deepEqual(await list(), []);
  }));

test("tokens can be added, limited, replaced and revoked, keeping the rest of the file", () =>
  withServer(async (s, tmp) => {
    const file = () => JSON.parse(readFileSync(tmp.tokensFile, "utf8"));
    const added = (await s.api("/tokens/add", { name: "new box", subdomains: ["box"], ports: [28700, 28705], maxTunnels: 2 })).data;
    assert.match(added.secret, /^[0-9a-f]{48}$/);
    assert.deepEqual(file().tokens[2], { name: "new box", token: added.secret, subdomains: ["box"], ports: [28700, 28705], maxTunnels: 2 });
    assert.equal(file()._comment, "keep me");
    assert.equal(file().tokens[0].note, "unknown field");
    assert.ok(!JSON.stringify((await s.api("/tokens")).data).includes(added.secret));

    const box = await agent(s, "box", added.secret);
    assert.equal(box.ok, true);
    assert.equal((await box.open({ kind: "http", subdomain: "nope" })).body.code, "subdomain_forbidden");

    await s.api("/tokens/limits", { name: "new box", subdomains: ["nope"] });
    assert.equal(await box.closed, 4004);
    const box2 = await agent(s, "box", added.secret);
    assert.equal((await box2.open({ kind: "http", subdomain: "nope" })).body.kind, "http");

    const { secret } = (await s.api("/tokens/replace", { name: "new box" })).data;
    assert.equal(await box2.closed, 4001);
    assert.equal((await agent(s, "box", added.secret)).ok, false);
    const box3 = await agent(s, "box", secret);
    assert.equal(box3.ok, true);

    await s.api("/tokens/revoke", { name: "new box" });
    assert.equal(await box3.closed, 4001);
    assert.equal(file().tokens.length, 2);
    if (process.platform !== "win32") assert.ok(!existsSync(`${tmp.tokensFile}.tmp`));

    assert.equal((await s.api("/tokens/revoke", { name: "laptop" })).status, 200);
    const last = await s.api("/tokens/revoke", { name: "pi" });
    assert.equal(last.status, 400);
    assert.equal((await s.api("/tokens/add", { name: "x", subdomains: ["Bad_Name"] })).status, 400);
    assert.equal((await s.api("/tokens/add", { name: "pi" })).status, 400);
  }));

test("a hand edit waits for reload, blocks other changes, and then applies", () =>
  withServer(async (s, tmp) => {
    const pi = await agent(s, "pi4");
    const laptop = await agent(s, "lap", LAPTOP);
    writeFileSync(tmp.tokensFile, JSON.stringify([
      { name: "pi", token: PI, maxTunnels: 3 },
      { name: "fresh", token: "fresh-secret-0123456789" },
    ]));
    const { pending } = (await s.api("/tokens")).data;
    assert.deepEqual(pending.diff, { added: ["fresh"], removed: ["laptop"], changed: ["pi"], replaced: [], renamed: [] });
    assert.equal((await s.api("/overview")).data.tokensPending, true);
    assert.equal(pi.ws.readyState, 1, "nothing happens before the reload");
    const conflict = await s.api("/tokens/add", { name: "x" });
    assert.deepEqual([conflict.status, conflict.data.error], [409, "conflict"]);

    await s.api("/tokens/reload", {});
    assert.equal(await pi.closed, 4004);
    assert.equal(await laptop.closed, 4001);
    assert.equal((await agent(s, "f", "fresh-secret-0123456789")).ok, true);
    assert.equal((await s.api("/tokens")).data.pending.changed, false);

    for (const bad of ["{ nope", "[]", JSON.stringify([{ name: "a", token: "short" }])]) {
      writeFileSync(tmp.tokensFile, bad);
      assert.ok((await s.api("/tokens")).data.pending.error);
      assert.equal((await s.api("/tokens/reload", {})).status, 400);
      assert.equal((await agent(s, "pi4")).ok, true, "the loaded tokens stay in force");
    }
  }));

test("the newer endpoints need the admin token; /status and /healthz are unchanged", async () => {
  await withServer(async (s) => {
    assert.equal((await s.api("/overview", undefined, "Bearer wrong")).status, 401);
    assert.equal((await s.api("/devices/block", undefined)).status, 405);
    assert.equal((await s.api("/status")).status, 200);
  });
  await withServer(async (s) => {
    assert.equal((await s.api("/status", undefined, "")).status, 200);
    for (const [path, body] of [["/overview"], ["/visitors"], ["/devices/block", {}]] as const) {
      const res = await s.api(path, body, "");
      assert.deepEqual([res.status, res.data.error], [403, "admin_token_required"]);
    }
  }, { adminToken: null });
});

test("rejected tokens are listed without the token, and repeats are folded", () =>
  withServer(async (s) => {
    for (let i = 0; i < 3; i++) await agent(s, "who\u202e\n", "wrong-secret-0123456789");
    const events = (await s.api("/events")).data.events.filter((e: any) => e.type === "rejected");
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].count, events[0].device, events[0].detail], [3, "who", "127.0.0.1"]);
    assert.ok(!JSON.stringify(events).includes("wrong-secret"));
  }));

test("the UI's own subdomain cannot be claimed", () =>
  withServer(async (s) => {
    const a = await agent(s, "pi4");
    for (const subdomain of ["tunnel-ui", "panel"]) {
      assert.equal((await a.open({ kind: "http", subdomain })).body.code, "subdomain_forbidden");
    }
  }));

test("a damaged policy file stops the server; a damaged history file does not", async () => {
  const tmp = tempDir();
  try {
    const dir = join(tmp.dir, "state");
    await (await State.open(dir, 12e6)).close();
    writeFileSync(join(dir, "devices.json"), "{{{");
    writeFileSync(join(dir, "visitors-1.json"), "null");
    await State.open(dir, 12e6);
    assert.ok(existsSync(join(dir, "devices.json.damaged")));
    writeFileSync(join(dir, "policy.json"), "{{{");
    await assert.rejects(State.open(dir, 12e6), /policy\.json cannot be read.*blocked devices/s);
  } finally {
    tmp.clean();
  }
});

test("an unwritable state folder is reported and tunnels still work", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const tmp = tempDir();
  const locked = join(tmp.dir, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o500);
  const s = await startServer(tmp, { stateDir: join(locked, "state") });
  try {
    assert.equal((await agent(s, "pi4")).ok, true);
    assert.match((await s.api("/overview")).data.storageProblem, /cannot write to STATE_DIR .*locked/);
  } finally {
    await s.stop();
    chmodSync(locked, 0o700);
    tmp.clean();
  }
});

// ---- alerts ------------------------------------------------------------------

async function webhook(statuses: number[] = []) {
  const got: Array<{ method: string; url: string; headers: Record<string, unknown>; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      got.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const status = statuses.shift() ?? 200;
      res.writeHead(status, status === 302 ? { location: "/elsewhere" } : {}).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test("one alert when a device stays away, one when it returns", () =>
  withServer(async (s) => {
    const hook = await webhook([500, 200]);
    try {
      const saved = await s.api("/settings/save", {
        alerts: {
          enabled: true, url: `${hook.url}/hook`, method: "POST", afterMinutes: 5,
          headers: [{ name: "Authorization", value: "Bearer s3cret" }],
          body: '{"text":"{{device}} is {{event}} ({{reason}}, {{offlineFor}})"}',
        },
      });
      assert.equal(saved.data.alerts.headers[0].value, MASK);
      assert.ok(!JSON.stringify(saved.data).includes("s3cret"));

      const tricky = 'pi "4"';
      const a = await agent(s, tricky);
      await agent(s, "steady");
      await a.stop();
      const now = Date.now();
      s.alerter.check(now + 4 * 60_000);
      await settle();
      assert.equal(hook.got.length, 0);
      s.alerter.check(now + 6 * 60_000);
      s.alerter.check(now + 7 * 60_000);
      await settle(120);
      assert.equal(hook.got.length, 2, "one alert, retried once after the 500");
      assert.equal(JSON.parse(hook.got[1]!.body).text, 'pi "4" is offline (agent stopped, 6 minutes)');
      assert.equal(hook.got[1]!.headers.authorization, "Bearer s3cret");

      await agent(s, tricky);
      s.alerter.check();
      s.alerter.check();
      await settle(80);
      assert.equal(hook.got.length, 3);
      assert.match(hook.got[2]!.body, /is online/);
      const types = (await s.api("/events")).data.events.map((e: any) => e.type);
      assert.equal(types.filter((t: string) => t === "alert_sent").length, 2);
    } finally {
      hook.close();
    }
  }));

test("blocked devices and devices already gone do not alert", () =>
  withServer(async (s) => {
    const hook = await webhook();
    try {
      await (await agent(s, "old-news")).stop();
      await settle(5);
      await s.api("/settings/save", { alerts: { enabled: true, url: hook.url, method: "GET", body: "", afterMinutes: 1, headers: [] } });
      await agent(s, "banned");
      await s.api("/devices/block", { token: "pi", name: "banned" });
      s.alerter.check(Date.now() + 3_600_000);
      await settle();
      assert.equal(hook.got.length, 0);
    } finally {
      hook.close();
    }
  }));

test("a test message reports the answer and does not follow redirects", () =>
  withServer(async (s) => {
    const hook = await webhook([204, 302]);
    try {
      const alerts = { url: `${hook.url}/{{device}}`, method: "POST", headers: [], body: "{}", afterMinutes: 5 };
      assert.deepEqual((await s.api("/settings/test", { alerts })).data, { ok: true, result: "HTTP 204" });
      assert.deepEqual((await s.api("/settings/test", { alerts })).data, { ok: false, result: "HTTP 302" });
      assert.deepEqual(hook.got.map((g) => g.url), ["/example-device", "/example-device"]);
    } finally {
      hook.close();
    }
  }));

test("bad alert settings are refused with a reason", () => {
  const current = { ...defaultSettings().alerts, headers: [{ name: "X-Key", value: "old" }] };
  const ok = { url: "https://example.com", method: "POST", headers: [], body: "{}", afterMinutes: 5 };
  assert.equal(readAlertSettings({ ...ok, headers: [{ name: "x-key", value: MASK }] }, current).headers[0]!.value, "old");
  for (const [bad, message] of [
    [{ url: "ftp://example.com" }, /https/],
    [{ url: "", enabled: true }, /webhook address/],
    [{ url: "https://me:pw@example.com" }, /Authorization/],
    [{ body: '{"a": {{device}}}' }, /not valid JSON/],
    [{ headers: [{ name: "Bad Name", value: "x" }] }, /not a valid header/],
    [{ headers: [{ name: "New", value: MASK }] }, /again/],
    [{ headers: [{ name: "A", value: "x\r\nB: y" }] }, /plain/],
    [{ afterMinutes: 0 }, /minutes/],
    [{ method: "DELETE" }, /method/],
  ] as const) {
    assert.throws(() => readAlertSettings({ ...ok, ...bad }, current), message);
  }
});

test("system stats give sane values, or null where the machine cannot say", async () => {
  const monitor = new SystemMonitor(process.cwd());
  await settle(120);
  await monitor.sample();
  const s = monitor.current;
  assert.ok(s.cpu !== null && s.cpu >= 0 && s.cpu <= 1);
  assert.ok(s.memUsed > 0 && s.memUsed <= s.memTotal);
  assert.ok(s.diskUsed! > 0 && s.diskUsed! <= s.diskTotal!);
  if (process.platform !== "linux") assert.equal(s.netIn, null);

  const missing = new SystemMonitor("/no/such/folder");
  await missing.sample();
  assert.equal(missing.current.diskTotal, null);
});

test("network counters skip loopback and virtual interfaces", () => {
  const text = [
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    "    lo: 9999 1 0 0 0 0 0 0 9999 1 0 0 0 0 0 0",
    "  ens5: 1000 1 0 0 0 0 0 0 300 1 0 0 0 0 0 0",
    "docker0: 5000 1 0 0 0 0 0 0 5000 1 0 0 0 0 0 0",
    "  eth1:7 1 0 0 0 0 0 0 8 1 0 0 0 0 0 0",
  ].join("\n");
  assert.deepEqual(parseNetDev(text), { in: 1007, out: 308 });
});

// ---- git ---------------------------------------------------------------------

test("everything private is ignored by git, wherever STATE_DIR is", async (t) => {
  const root = join(import.meta.dirname, "..", "..");
  try {
    execFileSync("git", ["-C", root, "rev-parse", "--git-dir"], { stdio: "ignore" });
  } catch {
    t.skip("not a git checkout");
    return;
  }
  const ignored = (path: string) => {
    try {
      execFileSync("git", ["-C", root, "check-ignore", "--no-index", "-q", path]);
      return true;
    } catch {
      return false;
    }
  };
  for (const path of [
    "server/state/visitors-1.json", "server/state/policy.json", "server/state/settings.json",
    "server/state/devices.json.damaged", "server/state/.devices.json.tmp", "ui/state/x.json", "state/x.json",
    "server/tokens.json", "server/tokens.json.tmp", "server/tokens.json.bak",
    "server/.env", "ui/.env", "ui/.env.local", "server/health.log", "client/up.yaml", "ui/screenshots/a.png",
  ]) {
    assert.ok(ignored(path), `${path} is not ignored`);
  }
  for (const path of ["server/tokens.example.json", "server/.env.example", "ui/.env.example"]) {
    assert.ok(!ignored(path), `${path} should be committed`);
  }

  const tmp = tempDir();
  try {
    const custom = join(tmp.dir, "my-data");
    await State.open(custom, 12e6);
    assert.match(readFileSync(join(custom, ".gitignore"), "utf8"), /^\*$/m);
    // A folder with other things in it is not ours to hide.
    await State.open(tmp.dir, 12e6);
    assert.ok(!existsSync(join(tmp.dir, ".gitignore")));
  } finally {
    tmp.clean();
  }
});

