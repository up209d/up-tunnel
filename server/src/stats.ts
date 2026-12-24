import { deviceKey } from "./keys.js";
import type { DbFile, Store } from "./store.js";

const FIVE_MIN = 5 * 60_000;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const MAX_DEVICES = 500;
const MAX_EVENTS = 1_000;
/** Outsiders can cause these at will, so they may not push everything else out. */
const MAX_REJECTED_EVENTS = 100;
const MAX_SESSIONS = 8_000;
const MAX_SESSIONS_PER_DEVICE = 300;
const COALESCE_MS = 10 * 60_000;
/** Rough JSON size of one traffic point; only used to stay under the size limit. */
const POINT_BYTES = 34;

export type EndReason =
  | "agent_stopped"
  | "connection_lost"
  | "heartbeat_lost"
  | "replaced"
  | "reconnect_requested"
  | "blocked"
  | "token_revoked"
  | "token_changed"
  | "server_stopped";

/** [startedAt, endedAt or 0 while online, why it ended] */
export type SessionSpan = [start: number, end: number, reason: EndReason | ""];

export interface DeviceRecord {
  token: string;
  name: string;
  firstSeen: number;
  connects: number;
  disconnects: number;
  reconnects: number;
  /** Connects caused by the server itself restarting; kept apart from flaky-device ones. */
  restartReconnects: number;
  remoteAddr: string;
  lanIp: string | null;
  lanPort: number | null;
  client: string;
  rttMs: number | null;
  bytesIn: number;
  bytesOut: number;
  sessions: SessionSpan[];
  /** An offline alert went out, so its return is worth announcing. */
  alerted?: boolean;
}

export type EventType =
  | "server_started"
  | "server_stopped"
  | "connected"
  | "reconnected"
  | "disconnected"
  | "rejected"
  | "blocked_attempt"
  | "tunnel_refused"
  | "alert_sent"
  | "alert_failed"
  | "action";

export interface ActivityEvent {
  id: number;
  at: number;
  type: EventType;
  token?: string;
  device?: string;
  detail?: string;
  /** Repeats folded into this entry. */
  count?: number;
}

interface DevicesData {
  devices: DeviceRecord[];
  events: ActivityEvent[];
  nextEventId: number;
}

/** [bucket number, visitor->device bytes, device->visitor bytes, connections] */
type Point = [bucket: number, bytesIn: number, bytesOut: number, conns: number];

interface TrafficData {
  series: Record<string, Point[]>;
}

export interface ConnectInfo {
  token: string;
  name: string;
  remoteAddr: string;
  lanIp: string | null;
  lanPort: number | null;
  client: string;
}

export const SERVER_SERIES = "server";

/**
 * Everything remembered about devices and traffic. The server keeps this rather than the
 * UI, so there are no gaps while the UI is off.
 */
export class Stats {
  readonly startedAt = Date.now();
  bytesIn = 0;
  bytesOut = 0;
  conns = 0;

  private readonly byKey = new Map<string, DeviceRecord>();
  /** Live sessions per device; two tokens sharing a name can make this exceed one. */
  private readonly live = new Map<string, number>();
  /** Devices that were online when the previous server process ended. */
  private readonly awaitingReturn = new Set<string>();

  private constructor(
    private readonly devicesFile: DbFile<DevicesData>,
    private readonly uptimeFile: DbFile<{ spans: Array<[number, number]> }>,
    private readonly recentFile: DbFile<TrafficData>,
    private readonly hoursFile: DbFile<TrafficData & { upTo: number }>,
    private readonly maxTrafficBytes: number,
    private readonly maxDevicesBytes: number,
  ) {
    for (const d of devicesFile.data.devices) this.byKey.set(deviceKey(d.token, d.name), d);
    this.closeLeftoverSessions();
    this.uptimeFile.data.spans.push([this.startedAt, this.startedAt]);
    this.rollHours(this.startedAt);
  }

  private static defaults() {
    return {
      devices: { devices: [], events: [], nextEventId: 1 } as DevicesData,
      uptime: { spans: [] as Array<[number, number]> },
      recent: { series: {} } as TrafficData,
      hours: { series: {}, upTo: 0 } as TrafficData & { upTo: number },
    };
  }

  static memory(store: Store): Stats {
    const d = Stats.defaults();
    return new Stats(
      store.file("devices.json", d.devices),
      store.file("uptime.json", d.uptime),
      store.file("traffic-recent.json", d.recent),
      store.file("traffic-hours.json", d.hours),
      store.maxBytes / 4,
      store.maxBytes / 12,
    );
  }

  static async open(store: Store): Promise<Stats> {
    const d = Stats.defaults();
    const devices = await store.load("devices.json", d.devices);
    if (!Array.isArray(devices.data.devices) || !Array.isArray(devices.data.events)) devices.data = d.devices;
    const uptime = await store.load("uptime.json", d.uptime);
    if (!Array.isArray(uptime.data.spans)) uptime.data = d.uptime;
    const recent = await store.load("traffic-recent.json", d.recent);
    if (!recent.data.series) recent.data = d.recent;
    const hours = await store.load("traffic-hours.json", d.hours);
    if (!hours.data.series) hours.data = d.hours;
    return new Stats(devices, uptime, recent, hours, store.maxBytes / 4, store.maxBytes / 12);
  }

  // ---- devices --------------------------------------------------------------

  get devices(): Iterable<[string, DeviceRecord]> {
    return this.byKey;
  }

  device(key: string): DeviceRecord | undefined {
    return this.byKey.get(key);
  }

  isOnline(key: string): boolean {
    return (this.live.get(key) ?? 0) > 0;
  }

  /** When the device went offline, or null while it is online. */
  offlineSince(d: DeviceRecord): number | null {
    const last = d.sessions.at(-1);
    return last && last[1] !== 0 ? last[1] : null;
  }

  connected(info: ConnectInfo): void {
    const now = Date.now();
    const key = deviceKey(info.token, info.name);
    let d = this.byKey.get(key);
    const isNew = !d;
    if (!d) {
      d = {
        token: info.token, name: info.name, firstSeen: now,
        connects: 0, disconnects: 0, reconnects: 0, restartReconnects: 0,
        remoteAddr: "", lanIp: null, lanPort: null, client: "", rttMs: null,
        bytesIn: 0, bytesOut: 0, sessions: [],
      };
      this.byKey.set(key, d);
      this.devicesFile.data.devices.push(d);
      this.dropOldestDevices();
    }
    d.remoteAddr = info.remoteAddr;
    d.lanIp = info.lanIp;
    d.lanPort = info.lanPort;
    d.client = info.client;
    d.rttMs = null;
    d.connects += 1;

    const afterRestart = this.awaitingReturn.delete(key);
    if (!isNew) {
      if (afterRestart) d.restartReconnects += 1;
      else d.reconnects += 1;
    }

    const live = this.live.get(key) ?? 0;
    this.live.set(key, live + 1);
    if (live === 0) d.sessions.push([now, 0, ""]);
    if (d.sessions.length > MAX_SESSIONS_PER_DEVICE) d.sessions.shift();

    this.event({
      type: isNew ? "connected" : "reconnected",
      token: info.token,
      device: info.name,
      detail: afterRestart ? "after a server restart" : undefined,
    });
  }

  disconnected(token: string, name: string, reason: EndReason): void {
    const key = deviceKey(token, name);
    const live = (this.live.get(key) ?? 1) - 1;
    if (live > 0) this.live.set(key, live);
    else this.live.delete(key);

    const d = this.byKey.get(key);
    if (!d) return;
    if (reason !== "server_stopped") d.disconnects += 1;
    const last = d.sessions.at(-1);
    if (live <= 0 && last && last[1] === 0) {
      last[1] = Date.now();
      last[2] = reason;
    }
    this.devicesFile.touch();
    // One event says the server stopped; one per device on top would bury it.
    if (reason !== "server_stopped") {
      this.event({ type: "disconnected", token, device: name, detail: reason });
    }
  }

  latency(token: string, name: string, rttMs: number): void {
    const d = this.byKey.get(deviceKey(token, name));
    if (d) d.rttMs = rttMs;
  }

  markAlerted(d: DeviceRecord, alerted: boolean): void {
    d.alerted = alerted || undefined;
    this.devicesFile.touch();
  }

  /** Share of the window the device was online, ignoring time the server was down. */
  availability(d: DeviceRecord, windowMs: number): number | null {
    const now = Date.now();
    const from = Math.max(now - windowMs, d.sessions[0]?.[0] ?? now);
    let up = 0;
    let online = 0;
    for (const [s, e] of this.serverSpans()) {
      const start = Math.max(s, from);
      const end = Math.min(e, now);
      if (end <= start) continue;
      up += end - start;
      for (const [ds, de] of d.sessions) {
        const a = Math.max(ds, start);
        const b = Math.min(de || now, end);
        if (b > a) online += b - a;
      }
    }
    return up > 0 ? Math.min(1, online / up) : null;
  }

  /** When the server was running, newest last. The current run ends now. */
  serverSpans(): Array<[number, number]> {
    const spans = this.uptimeFile.data.spans;
    return spans.map(([s, e], i) => [s, i === spans.length - 1 ? Date.now() : e]);
  }

  /** The previous process may have died without closing its sessions. */
  private closeLeftoverSessions(): void {
    const lastAlive = this.uptimeFile.data.spans.at(-1)?.[1] ?? this.startedAt;
    for (const [key, d] of this.byKey) {
      const last = d.sessions.at(-1);
      if (!last) continue;
      if (last[1] === 0) {
        last[1] = Math.max(last[0], lastAlive);
        last[2] = "server_stopped";
        this.devicesFile.touch();
      }
      if (last[2] === "server_stopped") this.awaitingReturn.add(key);
    }
  }

  private dropOldestDevices(): void {
    while (this.byKey.size > MAX_DEVICES) {
      let oldest: [string, DeviceRecord] | null = null;
      for (const entry of this.byKey) {
        const since = this.offlineSince(entry[1]);
        if (this.isOnline(entry[0]) || since === null) continue;
        if (!oldest || since < this.offlineSince(oldest[1])!) oldest = entry;
      }
      if (!oldest) return;
      this.byKey.delete(oldest[0]);
      this.devicesFile.data.devices = this.devicesFile.data.devices.filter((d) => d !== oldest![1]);
    }
  }

  // ---- activity -------------------------------------------------------------

  /** Repeats of the same thing within ten minutes become one entry with a count. */
  event(e: Omit<ActivityEvent, "id" | "at" | "count">, coalesce = false): void {
    const data = this.devicesFile.data;
    const now = Date.now();
    this.devicesFile.touch();
    let count: number | undefined;
    if (coalesce) {
      const i = data.events.findLastIndex(
        (o) =>
          now - o.at < COALESCE_MS &&
          o.type === e.type && o.token === e.token && o.device === e.device && o.detail === e.detail,
      );
      if (i !== -1) count = (data.events.splice(i, 1)[0]!.count ?? 1) + 1;
    }
    data.events.push({ id: data.nextEventId++, at: now, ...e, count });
    if (e.type === "rejected") {
      const rejected = data.events.filter((o) => o.type === "rejected");
      if (rejected.length > MAX_REJECTED_EVENTS) {
        data.events.splice(data.events.indexOf(rejected[0]!), 1);
      }
    }
    if (data.events.length > MAX_EVENTS) data.events.splice(0, data.events.length - MAX_EVENTS);
  }

  /** Newest first. */
  events(limit: number, device?: string): ActivityEvent[] {
    const out: ActivityEvent[] = [];
    const all = this.devicesFile.data.events;
    for (let i = all.length - 1; i >= 0 && out.length < limit; i--) {
      const e = all[i]!;
      if (device && (!e.device || deviceKey(e.token ?? "", e.device) !== device)) continue;
      out.push(e);
    }
    return out;
  }

  // ---- traffic --------------------------------------------------------------

  /** Adds traffic seen since the last call for one tunnel. */
  traffic(device: string, tunnel: string, bytesIn: number, bytesOut: number, conns: number): void {
    if (bytesIn === 0 && bytesOut === 0 && conns === 0) return;
    this.bytesIn += bytesIn;
    this.bytesOut += bytesOut;
    this.conns += conns;
    const d = this.byKey.get(device);
    if (d) {
      d.bytesIn += bytesIn;
      d.bytesOut += bytesOut;
      this.devicesFile.touch();
    }
    const bucket = Math.floor(Date.now() / FIVE_MIN);
    for (const key of [SERVER_SERIES, device, tunnel]) {
      const series = (this.recentFile.data.series[key] ??= []);
      const last = series.at(-1);
      if (last && last[0] === bucket) {
        last[1] += bytesIn;
        last[2] += bytesOut;
        last[3] += conns;
      } else {
        series.push([bucket, bytesIn, bytesOut, conns]);
      }
    }
    this.recentFile.touch();
  }

  history(key: string, range: "24h" | "30d"): { stepMs: number; from: number; to: number; points: Point[] } {
    const now = Date.now();
    this.rollHours(now);
    const recent = Object.hasOwn(this.recentFile.data.series, key) ? this.recentFile.data.series[key]! : [];
    if (range === "24h") {
      return {
        stepMs: FIVE_MIN, from: now - DAY, to: now,
        points: recent.filter((p) => p[0] * FIVE_MIN > now - DAY).map((p) => [p[0] * FIVE_MIN, p[1], p[2], p[3]]),
      };
    }
    const hours = Object.hasOwn(this.hoursFile.data.series, key) ? this.hoursFile.data.series[key]! : [];
    const thisHour = Math.floor(now / HOUR);
    return {
      stepMs: HOUR, from: now - 30 * DAY, to: now,
      points: [...hours, ...sumByHour(recent, thisHour, thisHour + 1)]
        .filter((p) => p[0] * HOUR > now - 30 * DAY)
        .map((p) => [p[0] * HOUR, p[1], p[2], p[3]]),
    };
  }

  /** Last hour as twelve sums, for the small charts in table rows. */
  spark(key: string): number[] {
    const out = new Array<number>(12).fill(0);
    if (!Object.hasOwn(this.recentFile.data.series, key)) return out;
    const first = Math.floor(Date.now() / FIVE_MIN) - 11;
    for (const p of this.recentFile.data.series[key]!.slice(-12)) {
      if (p[0] >= first) out[p[0] - first] = p[1] + p[2];
    }
    return out;
  }

  /** Folds finished hours into the 30-day series and drops what is too old. */
  private rollHours(now: number): void {
    const thisHour = Math.floor(now / HOUR);
    const hours = this.hoursFile.data;
    if (hours.upTo >= thisHour) return;
    const oldestHour = thisHour - 30 * 24;
    const oldestBucket = Math.floor((now - DAY) / FIVE_MIN);

    for (const [key, points] of Object.entries(this.recentFile.data.series)) {
      const done = sumByHour(points, hours.upTo, thisHour);
      if (done.length > 0) (hours.series[key] ??= []).push(...done);
      const keep = points.filter((p) => p[0] >= oldestBucket);
      if (keep.length > 0) this.recentFile.data.series[key] = keep;
      else delete this.recentFile.data.series[key];
    }
    for (const [key, points] of Object.entries(hours.series)) {
      const keep = points.filter((p) => p[0] >= oldestHour);
      if (keep.length > 0) hours.series[key] = keep;
      else delete hours.series[key];
    }
    hours.upTo = thisHour;
    this.hoursFile.touch();
    this.recentFile.touch();
  }

  // ---- limits and saving ----------------------------------------------------

  /** Drops whole series, longest-idle first, until traffic fits its share of the disk. */
  private trimTraffic(): void {
    const recent = this.recentFile.data.series;
    const hours = this.hoursFile.data.series;
    const lastActive = new Map<string, number>();
    let bytes = 0;
    for (const [key, points] of Object.entries(hours)) {
      bytes += key.length + points.length * POINT_BYTES;
      lastActive.set(key, (points.at(-1)?.[0] ?? 0) * HOUR);
    }
    for (const [key, points] of Object.entries(recent)) {
      bytes += key.length + points.length * POINT_BYTES;
      lastActive.set(key, (points.at(-1)?.[0] ?? 0) * FIVE_MIN);
    }
    if (bytes <= this.maxTrafficBytes) return;
    lastActive.delete(SERVER_SERIES);
    for (const [key] of [...lastActive].sort((a, b) => a[1] - b[1])) {
      if (bytes <= this.maxTrafficBytes) break;
      for (const group of [hours, recent]) {
        if (!group[key]) continue;
        bytes -= key.length + group[key].length * POINT_BYTES;
        delete group[key];
      }
    }
    this.hoursFile.touch();
    this.recentFile.touch();
  }

  private trimDevices(): void {
    const data = this.devicesFile.data;
    let sessions = data.devices.reduce((n, d) => n + d.sessions.length, 0);
    let bytes = Buffer.byteLength(JSON.stringify(data));
    while (sessions > MAX_SESSIONS || bytes > this.maxDevicesBytes) {
      const before = sessions + data.events.length;
      for (const d of data.devices) {
        if (d.sessions.length > 1) d.sessions.splice(0, Math.floor(d.sessions.length / 4) || 1);
      }
      if (bytes > this.maxDevicesBytes) data.events.splice(0, Math.ceil(data.events.length / 4));
      sessions = data.devices.reduce((n, d) => n + d.sessions.length, 0);
      bytes = Buffer.byteLength(JSON.stringify(data));
      if (sessions + data.events.length === before) return;
    }
  }

  get bytes(): { traffic: number; devices: number } {
    return {
      traffic: this.recentFile.bytes + this.hoursFile.bytes,
      devices: this.devicesFile.bytes + this.uptimeFile.bytes,
    };
  }

  async save(): Promise<void> {
    const now = Date.now();
    this.rollHours(now);
    this.trimTraffic();
    this.trimDevices();
    const uptime = this.uptimeFile.data;
    uptime.spans.at(-1)![1] = now;
    uptime.spans = uptime.spans.filter(([, e]) => e > now - 30 * DAY).slice(-500);
    this.uptimeFile.touch();
    await Promise.all([
      this.devicesFile.save(),
      this.uptimeFile.save(),
      this.recentFile.save(),
      this.hoursFile.save(),
    ]);
  }
}

/** Sums five-minute points into hours in [from, to). */
function sumByHour(points: Point[], from: number, to: number): Point[] {
  const out: Point[] = [];
  for (const [bucket, bytesIn, bytesOut, conns] of points) {
    const hour = Math.floor((bucket * FIVE_MIN) / HOUR);
    if (hour < from || hour >= to) continue;
    const last = out.at(-1);
    if (last && last[0] === hour) {
      last[1] += bytesIn;
      last[2] += bytesOut;
      last[3] += conns;
    } else {
      out.push([hour, bytesIn, bytesOut, conns]);
    }
  }
  return out;
}
