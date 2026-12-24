import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { LoginThrottle, Sessions } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { createUiServer } from "../src/server.js";

const PASSWORD = "correct-horse-battery";
const ADMIN = "the-admin-secret";
const HTTPS = "https://tunnel-ui.example.com";
const HTTP = "http://localhost:8083";

let admin: Server, ui: Server, base: string;
let upstream: { status: number; body: string } = { status: 200, body: '{"ok":true}' };
const seen: Array<{ method: string; url: string; auth?: string; body: string }> = [];

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));

before(async () => {
  admin = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      res.writeHead(upstream.status).end(upstream.body);
    });
  });
  const adminUrl = await listen(admin);
  ui = createUiServer(loadConfig({ UI_PASSWORD: PASSWORD, ADMIN_TOKEN: ADMIN, UI_ORIGIN: `${HTTPS}/, ${HTTP}`, ADMIN_URL: adminUrl }));
  base = await listen(ui);
});

after(() => {
  admin.close();
  ui.close();
  ui.closeAllConnections();
  admin.closeAllConnections();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { origin: HTTPS, ...headers } });

async function login(origin = HTTPS): Promise<string> {
  const res = await post("/api/login", { password: PASSWORD }, { origin });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie")!;
}
const cookieOf = (set: string) => set.split(";")[0]!;

test("nothing is readable or doable without logging in", async () => {
  seen.length = 0;
  for (const name of ["overview", "visitors", "tokens", "settings"]) {
    assert.equal((await fetch(`${base}/api/${name}`)).status, 401);
  }
  assert.equal((await post("/api/devices/block", {})).status, 401);
  assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie: "__Host-uptunnel=guess" } })).status, 401);
  assert.equal(seen.length, 0, "the tunnel server was never asked");
});

test("the cookie is locked down, and is host-only on https", async () => {
  const secure = await login();
  assert.match(secure, /^__Host-uptunnel=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200; Secure$/);
  assert.match(await login(HTTP), /^uptunnel=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200$/);
});

test("actions need the exact origin, even with a valid login", async () => {
  const cookie = cookieOf(await login());
  seen.length = 0;
  for (const origin of ["https://evil.example.com", "https://shop.tunnel-ui.example.com", "http://tunnel-ui.example.com", "null", ""]) {
    const res = await fetch(`${base}/api/devices/block`, { method: "POST", body: "{}", headers: { cookie, ...(origin ? { origin } : {}) } });
    assert.equal(res.status, 403, origin);
  }
  assert.equal((await post("/api/login", { password: PASSWORD }, { origin: "https://evil.example.com" })).status, 403);
  assert.equal(seen.length, 0);
  assert.equal((await post("/api/devices/block", { token: "t", name: "n" }, { cookie })).status, 200);
  assert.deepEqual(seen, [{ method: "POST", url: "/devices/block", auth: `Bearer ${ADMIN}`, body: '{"token":"t","name":"n"}' }]);
});

test("logging out ends the session, not just the cookie", async () => {
  const cookie = cookieOf(await login());
  assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie } })).status, 200);
  await post("/api/logout", {}, { cookie });
  assert.equal((await fetch(`${base}/api/overview`, { headers: { cookie } })).status, 401);
});

test("only listed calls reach the tunnel server", async () => {
  const cookie = cookieOf(await login());
  seen.length = 0;
  for (const path of ["status", "healthz", "devices/block", "../status", "overview/../status"]) {
    assert.equal((await fetch(`${base}/api/${path}`, { headers: { cookie } })).status, 404, path);
  }
  assert.equal((await post("/api/overview", {}, { cookie })).status, 404);
  assert.equal(seen.length, 0);
  await fetch(`${base}/api/history?range=30d&key=a%26b`, { headers: { cookie } });
  assert.equal(seen[0]!.url, "/history?range=30d&key=a%26b");
});

test("trouble with the tunnel server is explained and never looks like a logout", async () => {
  const cookie = cookieOf(await login());
  const ask = async () => {
    const res = await fetch(`${base}/api/overview`, { headers: { cookie } });
    const text = await res.text();
    assert.ok(!text.includes(ADMIN));
    return [res.status, JSON.parse(text).error];
  };
  upstream = { status: 401, body: "unauthorized\n" };
  assert.deepEqual(await ask(), [502, "admin_token_wrong"]);
  upstream = { status: 404, body: "not found\n" };
  assert.deepEqual(await ask(), [502, "server_outdated"]);
  upstream = { status: 403, body: '{"error":"admin_token_required"}' };
  assert.deepEqual(await ask(), [403, "admin_token_required"]);
  upstream = { status: 200, body: "{}" };

  const down = createUiServer(loadConfig({ UI_PASSWORD: PASSWORD, ADMIN_TOKEN: ADMIN, UI_ORIGIN: HTTPS, ADMIN_URL: "http://127.0.0.1:1" }));
  const url = await listen(down);
  const res = await fetch(`${url}/api/login`, { method: "POST", body: JSON.stringify({ password: PASSWORD }), headers: { origin: HTTPS } });
  const got = await fetch(`${url}/api/overview`, { headers: { cookie: cookieOf(res.headers.get("set-cookie")!) } });
  assert.deepEqual([got.status, (await got.json() as any).error], [502, "server_unreachable"]);
  down.close();
  down.closeAllConnections();
});

test("guessing is slowed per visitor and does not lock others out", async () => {
  const guess = (ip: string, password = "wrong") => post("/api/login", { password }, { "x-real-ip": ip });
  for (let i = 0; i < 5; i++) assert.equal((await guess("203.0.113.5")).status, 401);
  const blocked = await guess("203.0.113.5", PASSWORD);
  assert.equal(blocked.status, 429, "even the right password has to wait");
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
  assert.equal((await guess("203.0.113.6", PASSWORD)).status, 200);
});

test("the wait doubles, is capped, and is forgotten after an hour", () => {
  const t = new LoginThrottle();
  let now = 1_000_000;
  for (let i = 0; i < 5; i++) t.failed("a", now);
  assert.equal(t.wait("a", now), 5_000);
  t.failed("a", now);
  assert.equal(t.wait("a", now), 10_000);
  for (let i = 0; i < 40; i++) t.failed("a", now);
  assert.equal(t.wait("a", now), 15 * 60_000);
  assert.equal(t.wait("a", now + 61 * 60_000), 0);
  // One IPv6 customer controls a whole /64.
  for (let i = 0; i < 5; i++) t.failed(`2001:db8:1:2::${i}`, now);
  assert.ok(t.wait("2001:db8:1:2:ffff::9", now) > 0);
  assert.equal(t.wait("2001:db8:1:3::1", now), 0);
});

test("sessions expire after twelve hours", () => {
  const s = new Sessions();
  const id = s.create(0);
  assert.ok(s.valid(id, 12 * 3_600_000 - 1));
  assert.ok(!s.valid(id, 12 * 3_600_000));
});

test("pages carry a strict policy, and nothing outside public/ is served", async () => {
  const res = await fetch(base);
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /default-src 'none'.*frame-ancestors 'none'/);
  assert.ok(!csp.includes("unsafe"));
  assert.equal((await fetch(base, { headers: { "if-none-match": res.headers.get("etag")! } })).status, 304);

  // fetch() tidies such paths, so they are sent raw.
  const raw = (path: string) => new Promise<number>((resolve) => {
    httpRequest(base, { path }, (r) => { r.resume(); resolve(r.statusCode!); }).end();
  });
  for (const path of ["/../package.json", "/..%2f.env", "/.env", "/fonts/../../.env", "//etc/passwd"]) {
    assert.equal(await raw(path), 404, path);
  }
});

test("the page asks nothing of other sites and never writes raw HTML", () => {
  const dir = join(import.meta.dirname, "..", "public");
  for (const name of readdirSync(dir).filter((n) => /\.(js|css|html)$/.test(n))) {
    const text = readFileSync(join(dir, name), "utf8");
    assert.ok(!/\.innerHTML|insertAdjacentHTML|document\.write|\beval\(/.test(text), name);
    const urls = (text.match(/https?:\/\/[^\s"'`)]+/g) ?? []).filter((u) => !/www\.w3\.org|hooks\.example\.com/.test(u) && !u.startsWith("https?:"));
    assert.deepEqual(urls, [], name);
  }
});

test("a bad setup is refused with every problem named", () => {
  assert.throws(() => loadConfig({ UI_PASSWORD: "short", UI_ORIGIN: "tunnel-ui.example.com" }), (err: Error) => {
    for (const word of [/UI_PASSWORD/, /ADMIN_TOKEN/, /UI_ORIGIN/]) assert.match(err.message, word);
    assert.ok(!err.message.includes("short"));
    return true;
  });
});
