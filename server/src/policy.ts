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

interface PolicyData {
  blocked: BlockedDevice[];
  paused: PausedTunnel[];
}

/** Which devices are refused and which tunnels are paused. Outlives restarts. */
export class Policy {
  private constructor(private readonly file: DbFile<PolicyData>) {}

  static async open(store: Store): Promise<Policy> {
    return new Policy(
      await store.loadCritical<PolicyData>(
        "policy.json",
        { blocked: [], paused: [] },
        (d) => Array.isArray(d?.blocked) && Array.isArray(d?.paused),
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

  private commit(): Promise<boolean> {
    this.file.touch();
    return this.file.save();
  }
}
