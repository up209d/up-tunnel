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
  note?: string;
}

interface PolicyData {
  blocked: BlockedDevice[];
  paused: PausedTunnel[];
  /** Missing from files written before this existed. */
  localPorts?: LocalPorts[];
}

export type PortRange = Pick<LocalPorts, "from" | "to">;

export const MAX_NOTE = 80;
export const samePorts = (a: PortRange, b: PortRange) => a.from === b.from && a.to === b.to;
const overlaps = (a: PortRange, b: PortRange) => a.from <= b.to && a.to >= b.from;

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

  /**
   * Replaces and adds entries in one step, so an edited port is never open in between.
   * Entries that overlap become one, which cannot open a port or close one nobody listed.
   */
  changePorts(remove: readonly PortRange[], add: ReadonlyArray<PortRange & { note?: string }>): Promise<boolean> {
    const gone = this.localPorts.filter((p) => remove.some((r) => samePorts(r, p)));
    let list = this.localPorts.filter((p) => !gone.includes(p));
    for (const entry of add) {
      const joined = list.filter((p) => overlaps(p, entry));
      const notes = entry.note ? [entry.note] : [...new Set(joined.flatMap((p) => p.note ?? []))];
      const merged: LocalPorts = {
        from: Math.min(entry.from, ...joined.map((p) => p.from)),
        to: Math.max(entry.to, ...joined.map((p) => p.to)),
        at: Math.min(Date.now(), ...[...joined, ...gone.filter((p) => overlaps(p, entry))].map((p) => p.at)),
      };
      if (notes.length) merged.note = notes.join(", ").slice(0, MAX_NOTE);
      list = [...list.filter((p) => !joined.includes(p)), merged];
    }
    this.file.data.localPorts = list.sort((a, b) => a.from - b.from);
    return this.commit();
  }

  private commit(): Promise<boolean> {
    this.file.touch();
    return this.file.save();
  }
}
