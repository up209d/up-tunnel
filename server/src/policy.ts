import { deviceKey } from "./keys.js";
import type { DbFile, Store } from "./store.js";

export interface BlockedDevice {
  token: string;
  name: string;
  at: number;
}

export interface PausedTunnel {
  key: string;
  /** What it looked like when paused, so it can be listed while its device is away. */
  kind: "http" | "tcp";
  public: string;
  target: string;
  token: string;
  device: string;
  at: number;
}

/** TCP ports, first to last, that only programs on the server itself may connect to. */
export interface LocalPorts {
  from: number;
  to: number;
  at: number;
}

interface PolicyData {
  blocked: BlockedDevice[];
  paused: PausedTunnel[];
  /** Missing from files written before this existed. */
  localPorts?: LocalPorts[];
}

const validPorts = (list: unknown): boolean =>
  list === undefined ||
  (Array.isArray(list) && list.every((p) => Number.isInteger(p?.from) && Number.isInteger(p?.to)));

/** Refused devices, paused tunnels and ports closed to the internet. Outlives restarts. */
export class Policy {
  private constructor(private readonly file: DbFile<PolicyData>) {}

  static async open(store: Store): Promise<Policy> {
    return new Policy(
      await store.loadCritical<PolicyData>(
        "policy.json",
        { blocked: [], paused: [] },
        (d) => Array.isArray(d?.blocked) && Array.isArray(d?.paused) && validPorts(d.localPorts),
      ),
    );
  }

  static memory(store: Store): Policy {
    return new Policy(store.file<PolicyData>("policy.json", { blocked: [], paused: [] }));
  }

  get blocked(): readonly BlockedDevice[] {
    return this.file.data.blocked;
  }

  get paused(): readonly PausedTunnel[] {
    return this.file.data.paused;
  }

  get localPorts(): readonly LocalPorts[] {
    return this.file.data.localPorts ?? [];
  }

  get bytes(): number {
    return this.file.bytes;
  }

  isBlocked(token: string, name: string): boolean {
    const key = deviceKey(token, name);
    return this.blocked.some((b) => deviceKey(b.token, b.name) === key);
  }

  isPaused(key: string): boolean {
    return this.paused.some((p) => p.key === key);
  }

  isLocalOnly(port: number): boolean {
    return this.localPorts.some((p) => port >= p.from && port <= p.to);
  }

  /** Each of these takes effect at once; false means it could not be saved to disk. */
  block(token: string, name: string): Promise<boolean> {
    if (!this.isBlocked(token, name)) this.file.data.blocked.push({ token, name, at: Date.now() });
    return this.commit();
  }

  unblock(token: string, name: string): Promise<boolean> {
    const key = deviceKey(token, name);
    this.file.data.blocked = this.blocked.filter((b) => deviceKey(b.token, b.name) !== key);
    return this.commit();
  }

  pause(tunnel: Omit<PausedTunnel, "at">): Promise<boolean> {
    if (!this.isPaused(tunnel.key)) this.file.data.paused.push({ ...tunnel, at: Date.now() });
    return this.commit();
  }

  resume(key: string): Promise<boolean> {
    this.file.data.paused = this.paused.filter((p) => p.key !== key);
    return this.commit();
  }

  closePorts(from: number, to: number): Promise<boolean> {
    this.file.data.localPorts = [...this.localPorts, { from, to, at: Date.now() }].sort((a, b) => a.from - b.from);
    return this.commit();
  }

  openPorts(from: number, to: number): Promise<boolean> {
    this.file.data.localPorts = this.localPorts.filter((p) => p.from !== from || p.to !== to);
    return this.commit();
  }

  private commit(): Promise<boolean> {
    this.file.touch();
    return this.file.save();
  }
}
