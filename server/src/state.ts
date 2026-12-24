import { defaultSettings, openSettings, type SettingsFile } from "./alerts.js";
import { Policy } from "./policy.js";
import { Stats } from "./stats.js";
import { Store } from "./store.js";
import type { Tunnel } from "./types.js";
import { deviceKey } from "./keys.js";
import { VisitorLog } from "./visitors.js";

/** History may lose this much in a crash. Shorter would mostly just wear the disk. */
const SAVE_MS = 30_000;
const SAMPLE_MS = 5_000;

/** Everything the server remembers, apart from the tokens. */
export class State {
  private timers: NodeJS.Timeout[] = [];

  private constructor(
    readonly store: Store,
    readonly stats: Stats,
    readonly visitors: VisitorLog,
    readonly policy: Policy,
    readonly settings: SettingsFile,
  ) {}

  /** Nothing on disk; what tests and an embedded server use. */
  static memory(): State {
    const store = Store.memory();
    return new State(
      store,
      Stats.memory(store),
      VisitorLog.memory(store, visitorShare(store)),
      Policy.memory(store),
      store.file("settings.json", defaultSettings()),
    );
  }

  static async open(dir: string, maxBytes: number): Promise<State> {
    const store = Store.open(dir, maxBytes);
    return new State(
      store,
      await Stats.open(store),
      await VisitorLog.open(store, visitorShare(store)),
      await Policy.open(store),
      await openSettings(store),
    );
  }

  start(tunnels: () => Iterable<Tunnel>): void {
    this.timers = [
      setInterval(() => {
        for (const t of tunnels()) this.countTraffic(t);
      }, SAMPLE_MS),
      setInterval(() => void this.save(), SAVE_MS),
    ];
    for (const t of this.timers) t.unref();
  }

  /** Moves a tunnel's traffic since the last call into the history. */
  countTraffic(t: Tunnel): void {
    const { counted } = t;
    this.stats.traffic(
      deviceKey(t.agent.tokenName, t.agent.clientName),
      t.key,
      t.bytesToAgent - counted.bytesToAgent,
      t.bytesFromAgent - counted.bytesFromAgent,
      t.totalConns - counted.conns,
    );
    t.counted = { bytesToAgent: t.bytesToAgent, bytesFromAgent: t.bytesFromAgent, conns: t.totalConns };
  }

  get bytes() {
    const { traffic, devices } = this.stats.bytes;
    return {
      visitors: this.visitors.bytes,
      traffic,
      devices: devices + this.policy.bytes + this.settings.bytes,
      max: this.store.maxBytes,
    };
  }

  async save(): Promise<void> {
    await Promise.all([this.stats.save(), this.visitors.save(), this.settings.save()]);
  }

  async close(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    await this.save();
  }
}

/** Two thirds for visitors, a quarter for traffic, the rest for everything else. */
function visitorShare(store: Store): number {
  return Math.floor((store.maxBytes * 2) / 3);
}
