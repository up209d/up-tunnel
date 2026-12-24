import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { extname, join } from "node:path";

import { LoginThrottle, Sessions, samePassword } from "./auth.js";
import type { UiConfig } from "./config.js";

const MAX_BODY = 64 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

/** The only admin calls a browser can cause. */
const READS = new Set(["overview", "history", "device", "events", "visitors", "tokens", "settings"]);
const ACTIONS = new Set([
  "devices/reconnect", "devices/block", "devices/unblock",
  "tunnels/pause", "tunnels/resume",
  "ports/close", "ports/open",
  "visitors/clear",
  "tokens/add", "tokens/limits", "tokens/replace", "tokens/revoke", "tokens/reload",
  "settings/save", "settings/test",
]);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; " +
    "connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

interface Asset {
  body: Buffer;
  type: string;
  etag: string;
}

/** Read once at startup: requests then never touch the disk, so no path can escape public/. */
function loadAssets(dir: string): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const type = TYPES[extname(entry.name)];
    if (!entry.isFile() || !type) continue;
    const file = join(entry.parentPath ?? entry.path, entry.name);
    const body = readFileSync(file);
    const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 22)}"`;
    assets.set("/" + file.slice(dir.length + 1).replaceAll("\\", "/"), { body, type, etag });
  }
  assets.set("/", assets.get("/index.html")!);
  return assets;
}

export function createUiServer(cfg: UiConfig, publicDir = join(import.meta.dirname, "..", "public")): Server {
  const assets = loadAssets(publicDir);
  const sessions = new Sessions();
  const throttle = new LoginThrottle();

  /**
   * Tunnelled sites may live under the same parent domain as this UI. To a browser they are
   * "same-site", so SameSite cookies do not keep them out and they could plant cookies here.
   * Hence the __Host- prefix, and the exact Origin check on everything that acts.
   */
  const cookieName = (origin: string) => (origin.startsWith("https:") ? "__Host-uptunnel" : "uptunnel");
  const cookieNames: string[] = [...new Set(cfg.origins.map(cookieName))];

  const sessionIds = (req: IncomingMessage): string[] =>
    (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter(([name, value]) => value && cookieNames.includes(name!))
      .map(([, value]) => value!);

  const loggedIn = (req: IncomingMessage) => sessionIds(req).some((id) => sessions.valid(id));

  const setCookie = (origin: string, value: string, maxAge: number) =>
    `${cookieName(origin)}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
    (origin.startsWith("https:") ? "; Secure" : "");

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://ui");
    const path = url.pathname;

    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      const asset = assets.get(path);
      if (asset) {
        const headers = { "content-type": asset.type, etag: asset.etag, "cache-control": "no-cache" };
        if (req.headers["if-none-match"] === asset.etag) res.writeHead(304, headers).end();
        else res.writeHead(200, headers).end(req.method === "HEAD" ? undefined : asset.body);
        return;
      }
      if (path === "/api/session") {
        json(res, 200, { loggedIn: loggedIn(req) });
        return;
      }
      if (path.startsWith("/api/") && READS.has(path.slice(5))) {
        if (!loggedIn(req)) return json(res, 401, { error: "login_required", message: "Log in to continue." });
        return forward(res, "GET", path.slice(4) + url.search);
      }
      return json(res, 404, { error: "not_found", message: "There is nothing here." });
    }

    if (req.method !== "POST") return json(res, 405, { error: "wrong_method", message: "Use GET or POST." });

    const origin = req.headers.origin ?? "";
    if (!cfg.origins.includes(origin)) {
      return json(res, 403, {
        error: "wrong_origin",
        message: `This address is not listed in UI_ORIGIN. Add ${/^https?:\/\/[\w.:[\]-]{1,200}$/.test(origin) ? origin : "it"} to the UI's .env file and restart the UI.`,
      });
    }

    if (path === "/api/login") {
      const ip = clientIp(req);
      const wait = throttle.wait(ip);
      if (wait > 0) {
        res.setHeader("retry-after", Math.ceil(wait / 1000));
        return json(res, 429, {
          error: "too_many_attempts", retryAfterSec: Math.ceil(wait / 1000),
          message: "Too many wrong passwords.",
        });
      }
      const body = await readBody(req);
      if (body === null) return json(res, 413, { error: "too_large", message: "The request is too large." });
      let password: unknown;
      try {
        password = JSON.parse(body).password;
      } catch {
        /* handled as a wrong password */
      }
      if (typeof password !== "string" || !samePassword(password, cfg.password)) {
        throttle.failed(ip);
        console.warn(`${new Date().toISOString()} failed login from ${ip}`);
        return json(res, 401, { error: "wrong_password", message: "That password is not right." });
      }
      throttle.succeeded(ip);
      res.setHeader("set-cookie", setCookie(origin, sessions.create(), 12 * 60 * 60));
      return json(res, 200, { ok: true });
    }

    if (path === "/api/logout") {
      for (const id of sessionIds(req)) sessions.end(id);
      res.setHeader("set-cookie", setCookie(origin, "", 0));
      return json(res, 200, { ok: true });
    }

    if (path.startsWith("/api/") && ACTIONS.has(path.slice(5))) {
      if (!loggedIn(req)) return json(res, 401, { error: "login_required", message: "Log in to continue." });
      const body = await readBody(req);
      if (body === null) return json(res, 413, { error: "too_large", message: "The request is too large." });
      return forward(res, "POST", path.slice(4), body || "{}");
    }
    return json(res, 404, { error: "not_found", message: "There is nothing here." });
  }

  async function forward(res: ServerResponse, method: string, path: string, body?: string): Promise<void> {
    let status: number;
    let text: string;
    try {
      const upstream = await fetch(cfg.adminUrl + path, {
        method, body,
        headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: "error",
      });
      status = upstream.status;
      text = await upstream.text();
    } catch {
      return json(res, 502, { error: "server_unreachable", message: "The tunnel server is not answering." });
    }
    // Passed on as it is, this 401 would look to the page like an expired login.
    if (status === 401) {
      return json(res, 502, {
        error: "admin_token_wrong",
        message: "The tunnel server refused the UI. ADMIN_TOKEN must be the same in both .env files.",
      });
    }
    if (status === 404 && !text.startsWith("{")) {
      return json(res, 502, { error: "server_outdated", message: "The tunnel server is older than this UI. Update and restart it." });
    }
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(text);
  }

  return createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    handle(req, res).catch((err) => {
      console.error(`${new Date().toISOString()} request failed: ${(err as Error).message}`);
      if (!res.headersSent) json(res, 500, { error: "internal", message: "The UI could not do that. See its log." });
    });
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

/** Null when it is too large. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** nginx reports the visitor in X-Real-IP. Only a proxy on a private address is believed. */
function clientIp(req: IncomingMessage): string {
  const peer = (req.socket.remoteAddress ?? "").replace(/^::ffff:(?=\d+\.)/, "");
  const real = String(req.headers["x-real-ip"] ?? "").trim();
  const isPrivate = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(peer) || peer === "::1" || /^f[cd]/i.test(peer);
  return isPrivate && isIP(real) ? real : peer;
}
