import type { Tunnel } from "./types.js";

/** Stable identity of a device across sessions. JSON, so no name can imitate a separator. */
export function deviceKey(token: string, name: string): string {
  return JSON.stringify([token, name]);
}

/**
 * Stable identity of a tunnel across sessions; tunnel ids change on every reconnect.
 * An http tunnel is its subdomain. A tcp tunnel has no name of its own, so its target and
 * the port it asked for stand in — not the port it got, which may differ next time.
 */
export function tunnelKey(t: Tunnel): string {
  const owner = [t.agent.tokenName, t.agent.clientName];
  return JSON.stringify(
    t.kind === "http"
      ? [...owner, "http", t.subdomain]
      : [...owner, "tcp", t.subdomain ?? "", `${t.target.host}:${t.target.port}`, t.requestedPort ?? 0],
  );
}

/** Strips control and invisible formatting characters, which could disguise a name or a log line. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim()].slice(0, max).join("");
}
