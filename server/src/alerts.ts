import { logger } from "./log.js";
import type { State } from "./state.js";
import type { DeviceRecord } from "./stats.js";
import type { DbFile, Store } from "./store.js";
import type { TokenEntry } from "./tokens.js";

const log = logger("alerts");

const CHECK_MS = 10_000;
const TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

export interface AlertSettings {
  enabled: boolean;
  url: string;
  method: "POST" | "PUT" | "PATCH" | "GET";
  headers: Array<{ name: string; value: string }>;
  body: string;
  afterMinutes: number;
  /** Devices already offline before this are old news and never alert. */
  enabledAt: number;
}

export interface Settings {
  visitorLog: boolean;
  alerts: AlertSettings;
}

export const DEFAULT_BODY = `{
  "event": "{{event}}",
  "device": "{{device}}",
  "token": "{{token}}",
  "lastSeen": "{{lastSeen}}",
  "offlineFor": "{{offlineFor}}",
  "reason": "{{reason}}"
}`;

export function defaultSettings(): Settings {
  return {
    visitorLog: true,
    alerts: {
      enabled: false, url: "", method: "POST", headers: [], body: DEFAULT_BODY, afterMinutes: 5, enabledAt: 0,
    },
  };
}

export type SettingsFile = DbFile<Settings>;

export async function openSettings(store: Store): Promise<SettingsFile> {
  const defaults = defaultSettings();
  const file = await store.load<Settings>("settings.json", defaults);
  const saved = file.data as Partial<Settings>;
  // Fills in anything a newer version added.
  file.data = { ...defaults, ...saved, alerts: { ...defaults.alerts, ...saved.alerts } };
  return file;
}

/** Sent to the browser in place of a saved header value. */
export const MASK = "••••••••";

export class SettingsError extends Error {}

/** Validates what the UI sent. A masked header keeps the value already saved under that name. */
export function readAlertSettings(input: unknown, current: AlertSettings): AlertSettings {
  const raw = (input ?? {}) as Record<string, unknown>;
  const url = String(raw.url ?? "").trim();
  const enabled = raw.enabled === true;
  if (url || enabled) {
    let parsed: URL;
    try {
      // Placeholders are legal in the URL but not in every part of one, so check it filled in.
      parsed = new URL(render(url, SAMPLE, encodeURIComponent));
    } catch {
      throw new SettingsError("Enter a full webhook address, such as https://hooks.example.com/abc.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new SettingsError("The webhook address must start with https:// or http://.");
    }
    if (parsed.username || parsed.password) {
      throw new SettingsError("Put the login in an Authorization header, not in the webhook address.");
    }
  }
  if (url.length > 2000) throw new SettingsError("The webhook address is too long.");

  const method = String(raw.method ?? "POST").toUpperCase() as AlertSettings["method"];
  if (!["POST", "PUT", "PATCH", "GET"].includes(method)) throw new SettingsError("Unknown request method.");

  if (!Array.isArray(raw.headers ?? [])) throw new SettingsError("Headers must be a list.");
  const headers = ((raw.headers ?? []) as Array<Record<string, unknown>>)
    .map((h) => ({ name: String(h?.name ?? "").trim(), value: String(h?.value ?? "").trim() }))
    .filter((h) => h.name || h.value);
  if (headers.length > 20) throw new SettingsError("Use at most 20 headers.");
  for (const h of headers) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(h.name)) {
      throw new SettingsError(`"${h.name}" is not a valid header name.`);
    }
    if (h.value === MASK) {
      const saved = current.headers.find((c) => c.name.toLowerCase() === h.name.toLowerCase());
      if (!saved) throw new SettingsError(`Enter the value of the ${h.name} header again.`);
      h.value = saved.value;
    }
    if (!/^[\x20-\x7e]{0,4000}$/.test(h.value)) {
      throw new SettingsError(`The ${h.name} header may only contain plain English letters, numbers and symbols.`);
    }
  }

  const body = String(raw.body ?? "");
  if (body.length > 10_000) throw new SettingsError("The message body is too long.");
  if (body && method !== "GET" && isJson(headers)) {
    try {
      JSON.parse(render(body, SAMPLE, jsonEscape));
    } catch (err) {
      throw new SettingsError(`The message body is not valid JSON: ${(err as Error).message}`);
    }
  }

  const afterMinutes = Number(raw.afterMinutes ?? 5);
  if (!Number.isInteger(afterMinutes) || afterMinutes < 1 || afterMinutes > 10_080) {
    throw new SettingsError("The delay must be a whole number of minutes, from 1 to 10080.");
  }
  return {
    enabled, url, method, headers, body, afterMinutes,
    enabledAt: enabled ? (current.enabled ? current.enabledAt : Date.now()) : 0,
  };
}

type Values = Record<"event" | "device" | "token" | "lastSeen" | "offlineFor" | "reason", string>;

const SAMPLE: Values = {
  event: "test",
  device: "example-device",
  token: "example",
  lastSeen: "2026-01-01T12:00:00.000Z",
  offlineFor: "5 minutes",
  reason: "connection lost",
};

function render(template: string, values: Values, escape: (s: string) => string): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? escape(values[name as keyof Values]) : whole,
  );
}

const jsonEscape = (s: string) => JSON.stringify(s).slice(1, -1);

function contentType(headers: AlertSettings["headers"]): string {
  return headers.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "application/json";
}

const isJson = (headers: AlertSettings["headers"]) => /json/i.test(contentType(headers));

/** One attempt. Never follows a redirect, which could carry the headers to another site. */
async function post(s: AlertSettings, values: Values): Promise<{ ok: boolean; result: string }> {
  const type = contentType(s.headers);
  const escape = isJson(s.headers)
    ? jsonEscape
    : /x-www-form-urlencoded/i.test(type)
      ? encodeURIComponent
      : (v: string) => v;
  const headers = new Headers({ "user-agent": "uptunnel" });
  for (const h of s.headers) headers.set(h.name, h.value);
  const hasBody = s.method !== "GET" && s.body !== "";
  if (hasBody && !headers.has("content-type")) headers.set("content-type", type);
  try {
    const res = await fetch(render(s.url, values, encodeURIComponent), {
      method: s.method,
      headers,
      body: hasBody ? render(s.body, values, escape) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    return { ok: res.ok, result: `HTTP ${res.status}` };
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    return { ok: false, result: e.name === "TimeoutError" ? "no answer in 10 seconds" : (e.cause?.code ?? e.message) };
  }
}

export function duration(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (min < 60) return unit(min, "minute");
  if (min < 48 * 60) return `${unit(Math.floor(min / 60), "hour")} ${unit(min % 60, "minute")}`;
  return unit(Math.floor(min / 1440), "day");
}

/** Tells a webhook when a device has been away too long, and when it is back. */
export class Alerter {
  private timer: NodeJS.Timeout | null = null;
  /** Per device, so "back online" cannot overtake a retried "offline". */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly state: State,
    private readonly tokens: TokenEntry[],
    private readonly retryDelaysMs = RETRY_DELAYS_MS,
  ) {}

  start(): void {
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  test(settings: AlertSettings): Promise<{ ok: boolean; result: string }> {
    if (!settings.url) return Promise.resolve({ ok: false, result: "no webhook address" });
    return post(settings, SAMPLE);
  }

  check(now = Date.now()): void {
    const settings = this.state.settings.data.alerts;
    const { stats, policy } = this.state;
    for (const [key, d] of stats.devices) {
      const offlineSince = stats.offlineSince(d);
      if (offlineSince === null) {
        if (!d.alerted) continue;
        const before = d.sessions.at(-2);
        stats.markAlerted(d, false);
        if (settings.enabled) this.send("online", key, d, before?.[1] ?? now, d.sessions.at(-1)![0]);
        continue;
      }
      if (!settings.enabled || d.alerted || offlineSince < settings.enabledAt) continue;
      // A server restart disconnects everyone; give them the full delay to come back.
      if (now - Math.max(offlineSince, stats.startedAt) < settings.afterMinutes * 60_000) continue;
      if (policy.isBlocked(d.token, d.name)) continue;
      if (!this.tokens.some((t) => t.name === d.token)) continue;
      stats.markAlerted(d, true);
      this.send("offline", key, d, offlineSince, now);
    }
  }

  private send(event: "offline" | "online", key: string, d: DeviceRecord, since: number, until: number): void {
    const settings = { ...this.state.settings.data.alerts };
    const ended = event === "offline" ? d.sessions.at(-1) : d.sessions.at(-2);
    const values: Values = {
      event,
      device: d.name,
      token: d.token,
      lastSeen: new Date(since).toISOString(),
      offlineFor: duration(until - since),
      reason: (ended?.[2] || "unknown").replaceAll("_", " "),
    };
    const previous = this.queues.get(key) ?? Promise.resolve();
    const job = previous.then(() => this.deliver(settings, values, d));
    this.queues.set(key, job);
    void job.finally(() => {
      if (this.queues.get(key) === job) this.queues.delete(key);
    });
  }

  private async deliver(settings: AlertSettings, values: Values, d: DeviceRecord): Promise<void> {
    let last = await post(settings, values);
    for (const delay of this.retryDelaysMs) {
      if (last.ok) break;
      await new Promise((r) => setTimeout(r, delay).unref());
      last = await post(settings, values);
    }
    if (!last.ok) log.warn("alert not delivered", { device: d.name, event: values.event, result: last.result });
    this.state.stats.event({
      type: last.ok ? "alert_sent" : "alert_failed",
      token: d.token,
      device: d.name,
      detail: `${values.event}: ${last.result}`,
    });
  }
}
